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
