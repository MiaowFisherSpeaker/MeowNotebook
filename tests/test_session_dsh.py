import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import call, patch

import ccnb
import dsh


class DshHistoryTest(unittest.TestCase):
    def test_compressed_generation_with_human_followup_and_tool(self):
        if not shutil.which("zstd"):
            self.skipTest("zstd is needed for DSH compressed history")
        sid = "session-example"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / ".dsh"
            folder = home / "sessions" / "--project--" / sid
            folder.mkdir(parents=True)
            links = root / "links"
            records = [{"type": "session", "id": sid, "createdAt": 1000, "cwd": "/tmp/project"}]

            def event(kind, data):
                records.append({"type": kind, "time": 1000 + len(records) * 1000, "data": data})

            def user(text, source):
                event("user/message", {"source": {"kind": source}, "content": [{"type": "text", "text": text}]})

            event("turn/start", {"turn": 1})
            user("First question", "user")
            user("Internal context", "runtime-context")
            event("assistant/message", {"message": {"content": [{"type": "reasoning", "text": "Thinking"}]}})
            event("tool/call", {"name": "read"})
            user("Follow-up", "user")
            event("assistant/message", {"message": {"content": [{"type": "text", "text": "The answer"}]},
                                        "usage": {"outputTokens": 5}})
            event("turn/end", {"reason": {"kind": "completed"}})
            event("session/title", {"title": "Named conversation"})
            (folder / "session.jsonl").write_text('{"type":"session","createdAt":1000}\n', encoding="utf-8")
            data = "".join(json.dumps(record) + "\n" for record in records).encode()
            compressed = folder / "session.v4.jsonl.zstd"
            with compressed.open("wb") as stream:
                subprocess.run(["zstd", "-q", "-c"], input=data, stdout=stream, check=True)
            with patch.multiple(dsh, HOME=home, LINKS=links, _link_time=float("-inf")):
                path, = dsh.session_files()
                self.assertEqual(path.resolve(), compressed)
                meta, turns = ccnb.parse_session(path)
                self.assertEqual(meta["title"], "Named conversation")
                self.assertEqual(meta["usage"], {"outputTokens": 5})
                self.assertEqual(meta["questions"], 1)
                self.assertEqual(turns[0]["q"], "First question")
                self.assertEqual(turns[0]["follows"][0]["q"], "Follow-up")
                self.assertEqual(turns[0]["tools"], 1)
                self.assertEqual(turns[0]["texts"], ["The answer"])
                self.assertEqual(turns[0]["reasoning"], ["Thinking"])

    def test_queue_submission_preserves_request_identity(self):
        with patch.object(dsh, "rpc", return_value={"accepted": True}) as rpc:
            dsh.prompt("session-example", "Continue", "retry-id", "steer")
        rpc.assert_called_once_with("session/prompt", {"sessionId": "session-example", "requestId": "retry-id",
                                                       "mode": "steer", "content": [{"type": "text", "text": "Continue"}]})

    def test_create_uses_workspace_for_canonical_project_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            project = root / "project"
            project.mkdir()
            alias = root / "alias"
            alias.symlink_to(project, target_is_directory=True)
            with (patch.object(dsh, "rpc", side_effect=[{"workspace": {"workspaceId": "project-id"}},
                                                        {"sessionId": "session-example"}]) as rpc,
                  patch.object(dsh.uuid, "uuid4", return_value="example"),
                  patch.object(dsh, "sessions") as sessions):
                self.assertEqual(dsh.create(alias), "session-example")
            self.assertEqual(rpc.call_args_list, [call("workspace/create", {"path": str(project.resolve())}),
                                                  call("session/create", {"workspaceId": "project-id",
                                                                          "sessionId": "session-example"})])
            sessions.assert_called_once_with(force=True)


class DshInteractionTest(unittest.TestCase):
    def setUp(self):
        self.stream = dsh.RemoteInputs()
        self.stream.started = True
        self.stream.update({"type": "ready", "clientId": "owner"})
        self.event = {"type": "waterfall", "eventId": "abc", "agentId": "session-one",
                      "event": "approval/request", "request": {"toolName": "bash", "callId": "call1"}}
        self.stream.update(self.event)

    def test_approval_is_bound_to_one_session_and_one_delivery(self):
        with patch.object(dsh, "rpc") as rpc:
            for sid, value in [("session-two", "allowed-once"), ("session-one", "always")]:
                with self.assertRaises(ValueError):
                    self.stream.answer(sid, "abc", value)
            rpc.assert_not_called()
            self.stream.answer("session-one", "abc", "allowed-once")
            with self.assertRaises(ValueError):
                self.stream.answer("session-one", "abc", "rejected")
            rpc.assert_called_once_with("$events/result", {"clientId": "owner", "eventId": "abc",
                                                         "outcome": {"kind": "result", "value": "allowed-once"}})

    def test_web_cancel_during_failed_submit_does_not_restore_request(self):
        def fail(*args):
            self.stream.update({"type": "cancel", "eventId": "abc"})
            raise RuntimeError("closed")

        with patch.object(dsh, "rpc", side_effect=fail), self.assertRaises(RuntimeError):
            self.stream.answer("session-one", "abc", "rejected")
        self.assertEqual(self.stream.pending("session-one"), [])

    def test_pending_view_uses_exact_tool_call_and_tracks_archiving(self):
        records = [{"event": {"type": "tool/call", "data": {"callId": key, "arguments": key}}}
                   for key in ("call1", "call2")]
        self.stream.update({"type": "archived", "ids": ["session-one"]})
        with (patch.object(dsh, "inputs", self.stream),
              patch.object(dsh, "state", return_value={"running": True, "pendingInput": ["approval"]}),
              patch.object(dsh, "rpc", return_value={"records": records})):
            view = ccnb.dsh_view("session-one")
            self.assertTrue(view["archived"])
            self.assertEqual(view["requests"], [dict(self.event, arguments="call1")])
            self.assertFalse(self.stream.pending("session-two"))

    def test_question_ids_and_choices_come_from_host(self):
        question = {"id": "q1", "options": [{"label": "Yes"}, {"label": "No"}]}
        self.stream.update(dict(self.event, event="user-questions/request", request={"questions": [question]}))
        with patch.object(dsh, "rpc") as rpc:
            with self.assertRaises(ValueError):
                self.stream.answer("session-one", "abc", [{"selected": ["Other"]}])
            self.stream.answer("session-one", "abc", [{"selected": ["Yes"]}])
            self.assertEqual(rpc.call_args.args[1]["outcome"]["value"], {"answers": [{"id": "q1", "selected": ["Yes"]}]})

    def test_temp_workspace_and_delegated_sessions(self):
        for cwd in ("/tmp", "/tmp/meownotebook-agy-review-abcd", "/var/tmp/ccnb-agy-summary-test"):
            self.assertTrue(ccnb.excluded_workspace(cwd))
        self.assertFalse(ccnb.excluded_workspace("/home/user/tmp"))
        parser = ccnb.CodexParser(Path("child.jsonl"))
        parser._line(json.dumps({"type": "session_meta", "payload": {"cwd": "/home/user/project",
                     "source": {"subagent": {"thread_spawn": {"depth": 1}}}}}).encode(), 0)
        self.assertTrue(ccnb.excluded_session(parser.meta))

    def test_web_link_targets_only_a_known_session_after_login(self):
        with (patch.object(dsh, "token", return_value="login"),
              patch.object(dsh, "sessions", return_value={"session-one": {}}) as sessions):
            root = f"http://localhost:{dsh.PORT}/?token=login"
            self.assertEqual(dsh.web_url(), root)
            sessions.assert_not_called()
            self.assertEqual(dsh.web_url("session-one"), root + "#meownotebook=session-one")
            sessions.assert_called_once_with(force=True)
            for invalid in ("session-other", "one&sid=two", "../other"):
                with self.assertRaises(ValueError):
                    dsh.web_url(invalid)

    def test_replacing_a_request_in_the_same_session_changes_the_snapshot(self):
        before, _ = self.stream.snapshot()
        self.stream.update({"type": "cancel", "eventId": "abc"})
        self.stream.update(dict(self.event, eventId="next"))
        after, _ = self.stream.snapshot()
        self.assertEqual(before, {"abc": "session-one"})
        self.assertEqual(after, {"next": "session-one"})
        with self.assertRaises(ValueError):
            self.stream.answer("session-one", "abc", "allowed-once")
