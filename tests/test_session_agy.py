import json
import sqlite3
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

import agy_history
import ccnb


SID = "12ac02e0-1817-4fa6-8b87-ac343e78c3c0"
TEMP_SID = "agy-010203040506"


def varint(n):
    out = bytearray()
    while n > 127:
        out.append((n & 127) | 128)
        n >>= 7
    return bytes(out) + bytes([n])


def field(n, value):
    if isinstance(value, int):
        return varint(n * 8) + varint(value)
    if isinstance(value, str):
        value = value.encode()
    return varint(n * 8 + 2) + varint(len(value)) + value


class AgySessionsTest(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        for m, name, value in [
            (agy_history, "HOME", self.root),
            (ccnb, "PROJECTS", self.root / "claude"),
            (ccnb, "CODEX_SESSIONS", self.root / "codex-sessions"),
            (ccnb, "CODEX_LINKS", self.root / "codex"),
            (ccnb, "_codex_sync", [0.0]),
            (ccnb, "META_CACHE", self.root / "cache.json"),
            (ccnb, "_meta_cache", {}),
            (ccnb, "_meta_loaded", False),
            (ccnb, "_index", None),
            (ccnb, "_agy_aliases", {}),
            (ccnb, "_q_cool", {}),
            (ccnb, "_q_idle", {}),
            (ccnb, "QUEUE", self.root / "queue.json"),
        ]:
            stack.enter_context(patch.object(m, name, value))
        self.path = agy_history.conversation_path(SID)
        self.path.parent.mkdir()
        self.db = sqlite3.connect(self.path)
        stack.callback(self.db.close)
        self.db.execute("PRAGMA journal_mode=wal")
        self.db.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type, step_format, metadata, step_payload)")
        self.summaries = sqlite3.connect(self.root / "conversation_summaries.db")
        stack.callback(self.summaries.close)
        self.summaries.execute("PRAGMA journal_mode=wal")
        self.summaries.execute(
            "CREATE TABLE conversation_summaries (conversation_id, title, workspace_uris, last_modified_time)"
        )
        self.cwd = self.root / "有 空格的目录"
        self.cwd.mkdir()
        self.summaries.execute("INSERT INTO conversation_summaries VALUES (?, '', ?, ?)",
                               (SID, json.dumps([self.cwd.as_uri()]), "2026-12-02 03:01:10+00:00"))
        self.summaries.commit()
        self.step(0, 14, field(19, field(2, "请查看这个文件")))

    def step(self, pos, kind, payload):
        metadata = field(1, field(1, 1796180400 + pos))
        self.db.execute("INSERT INTO steps VALUES (?, ?, 0, ?, ?)", (pos, kind, metadata, payload))
        self.db.commit()

    def test_history_reads_open_wal_and_refreshes_title(self):
        first = ccnb.session_index()
        self.assertEqual(first.by_id[SID], self.path)
        meta, turns = ccnb.cached_parse(self.path)
        self.assertEqual(meta["title"], "请查看这个文件")
        self.assertEqual(meta["cwd"], str(self.cwd))
        self.assertEqual(turns[0]["texts"], [])
        mtime = self.path.stat().st_mtime_ns
        reply = "[打开文件](file:///tmp/notes.md#L2) [网页](https://example.com/)"
        self.step(1, 15, field(20, field(7, field(2, "read_file"))))
        self.step(2, 15, field(20, field(8, reply)))
        self.assertEqual(self.path.stat().st_mtime_ns, mtime)
        self.summaries.execute("UPDATE conversation_summaries SET title='查看文件'")
        self.summaries.commit()
        with patch.object(ccnb, "INDEX_MAX_AGE", 0):
            second = ccnb.session_index()
        self.assertNotEqual(first.fingerprints[SID], second.fingerprints[SID])
        meta, turns = ccnb.cached_parse(self.path)
        self.assertEqual(meta["title"], "查看文件")
        self.assertEqual(turns[0]["texts"], [reply])
        self.assertEqual(turns[0]["tools"], 1)

    def test_terminal_identity_and_queue_follow_first_saved_session(self):
        terminal = {"name": "agy-test", "launch_sid": TEMP_SID, "cli": "agy", "pid": 10, "cwd": str(self.cwd)}
        queued = {"id": "test", "text": "第二个问题", "ts": "2026-12-02T03:01:10+00:00"}
        self.assertNotEqual(ccnb.pending_title(terminal), ccnb.pending_title({**terminal, "name": "agy-other"}))
        ccnb._write_json(ccnb.QUEUE, {TEMP_SID: [queued]})
        with (patch.object(agy_history, "active_sessions", return_value={SID: 11}),
              patch.object(ccnb, "_proc_tree", return_value=[10, 11]),
              patch.object(ccnb.term, "screen_state", return_value={"ready": True, "busy": False, "menu": None})):
            self.assertEqual(ccnb.link_terms([terminal])[0]["sid"], SID)
            self.assertIsNone(ccnb.session_owner(self.path, [terminal]))
            self.assertEqual(ccnb.session_owner(self.path, [])["pid"], 11)
        self.assertEqual(ccnb._agy_aliases[TEMP_SID], SID)
        self.assertEqual(ccnb.queue_items(SID), [queued])
        self.assertEqual(ccnb.queue_items(TEMP_SID), [queued])

    def test_resume_uses_agy_and_original_workspace(self):
        with (patch.object(ccnb.term, "list_sessions", return_value=[]),
              patch.object(agy_history, "active_sessions", return_value={}),
              patch.object(ccnb, "cli_prefs", return_value={"effort": {}, "model": {}}),
              patch.object(ccnb.term, "new_session", return_value="resumed") as launch):
            self.assertEqual(ccnb.continue_session(SID), "resumed")
        launch.assert_called_once_with(str(self.cwd), ["--resume", SID], cli="agy", effort=None, model=None, sid=SID)

    def test_exclusion_covers_all_three_clis_and_direct_lookup(self):
        claude = "b4a2c18d-ee2b-4820-b7ce-ddf13de6be53"
        codex = "81a50a3d-3153-4e21-b4d0-4678f46a9ef1"
        group_prompt = ('你是群聊「示例」的成员 Reviewer,以及群主(真人)。\n\n=====\n\n'
                        '读取内部成员专用关键词。')

        self.summaries.execute("UPDATE conversation_summaries SET workspace_uris=?",
                               (json.dumps([(self.root / ".cache" / "scratch").as_uri()]),))
        self.summaries.commit()
        claude_file = ccnb.PROJECTS / "work" / f"{claude}.jsonl"
        claude_file.parent.mkdir(parents=True)
        claude_file.write_text(json.dumps({"type": "user", "cwd": str(self.cwd),
                                          "message": {"content": group_prompt}}) + "\n", encoding="utf-8")
        codex_file = ccnb.CODEX_SESSIONS / "2026" / "12" / "02" / f"rollout-example-{codex}.jsonl"
        codex_file.parent.mkdir(parents=True)
        codex_file.write_text(json.dumps({"type": "session_meta",
                                          "payload": {"cwd": str(self.root / "AnytimeGroupChat" / "work")}}) + "\n",
                              encoding="utf-8")
        for sid in (SID, claude, codex):
            self.assertIsNone(ccnb.find_session(sid))
        self.assertEqual(ccnb.session_index().excluded, {SID, claude, codex})
        self.assertEqual(ccnb.search("内部成员专用关键词")["hits"], 0)
        self.assertFalse(ccnb.excluded_workspace(str(self.root / ".cache-backup")))
        self.assertFalse(ccnb._group_prompt("整理一下群主在群聊提到的 action 和 messages。"))
        self.assertEqual(ccnb.link_terms([{"cwd": str(self.root / ".cache"), "launch_sid": claude}]), [])
