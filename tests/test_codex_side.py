import json
import os
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# 延迟到 setUpClass 再导入项目模块，避免提前固化 test_groups.py 的环境变量。
ccnb = codex_accounts = codex_side = term = None


FAKE_APP_SERVER = r'''#!/usr/bin/env python3
import json, os, sys, threading, time
from pathlib import Path

log_file = Path(os.environ["FAKE_SIDE_LOG"])
hold_file = Path(os.environ["FAKE_SIDE_HOLD"])
write_lock = threading.Lock()
state = {"seq": 0, "interrupted": set()}

def emit(obj):
    with write_lock:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()

def record(method, params):
    with open(log_file, "a", encoding="utf-8") as f:
        f.write(json.dumps({"method": method, "params": params}, ensure_ascii=False) + "\n")

def run_turn(tid, turn_id, prompt):
    emit({"method": "turn/started", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "inProgress"}}})
    emit({"method": "item/started", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "reasoning", "id": "r1"}}})
    emit({"method": "item/reasoning/summaryTextDelta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "r1", "summaryIndex": 0, "delta": "核对只读代码"}})
    emit({"method": "item/started", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "commandExecution", "id": "c1", "command": "rg cache src/"}}})
    emit({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "commandExecution", "id": "c1", "command": "rg cache src/", "status": "completed", "exitCode": 0}}})
    emit({"method": "item/started", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "agentMessage", "id": "a1", "phase": "final_answer"}}})
    while hold_file.exists() and turn_id not in state["interrupted"]:
        time.sleep(0.03)
    if turn_id in state["interrupted"]:
        emit({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "interrupted"}}})
        return
    reply = "结论：缓存 TTL 设为 60s。" if "收敛" in prompt else f"侧栏回复：{prompt[:40]}"
    emit({"method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "a1", "delta": reply[:6]}})
    emit({"method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "a1", "delta": reply[6:]}})
    emit({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "agentMessage", "id": "a1", "phase": "final_answer", "text": reply}}})
    emit({"method": "turn/completed", "params": {"threadId": tid, "turn": {"id": turn_id, "status": "completed"}}})

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    m = msg.get("method")
    p = msg.get("params") or {}
    rid = msg.get("id")
    if m == "initialize":
        emit({"id": rid, "result": {"userAgent": "fake-codex"}})
    elif m == "initialized":
        continue
    elif m == "thread/fork":
        record(m, p)
        state["seq"] += 1
        sid = f"01a27f00-0000-7000-8000-{state['seq']:012x}"
        emit({"id": rid, "result": {"thread": {"id": sid, "forkedFromId": p["threadId"], "ephemeral": p.get("ephemeral", False), "cwd": p.get("cwd") or "/tmp"}}})
    elif m == "thread/resume":
        record(m, p)
        emit({"id": rid, "result": {"thread": {"id": p["threadId"]}}})
    elif m == "thread/name/set":
        record(m, p)
        emit({"id": rid, "result": {}})
    elif m == "thread/delete":
        record(m, p)
        emit({"id": rid, "result": {}})
    elif m == "turn/start":
        record(m, p)
        state["seq"] += 1
        turn_id = f"turn-{state['seq']}"
        prompt = "".join(x.get("text", "") for x in p.get("input") or [])
        emit({"id": rid, "result": {"turn": {"id": turn_id, "status": "inProgress"}}})
        threading.Thread(target=run_turn, args=(p["threadId"], turn_id, prompt), daemon=True).start()
    elif m == "turn/steer":
        record(m, p)
        emit({"id": rid, "result": {"turnId": p.get("expectedTurnId")}})
    elif m == "turn/interrupt":
        record(m, p)
        state["interrupted"].add(p.get("turnId"))
        emit({"id": rid, "result": {}})
    else:
        emit({"id": rid, "result": {}})
'''


class CodexSideTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global ccnb, codex_accounts, codex_side, term
        import ccnb as _ccnb
        import codex_accounts as _codex_accounts
        import codex_side as _codex_side
        import term as _term
        ccnb, codex_accounts, codex_side, term = _ccnb, _codex_accounts, _codex_side, _term

    def setUp(self):
        self.td = tempfile.TemporaryDirectory(prefix="ccnb-test-side-")
        self.root = Path(self.td.name)
        self.side_file = self.root / "codex-sides.json"
        self.log_file = self.root / "rpc.jsonl"
        self.hold_file = self.root / "hold"
        self.fake_bin = self.root / "fake-codex"
        self.fake_bin.write_text(FAKE_APP_SERVER, encoding="utf-8")
        os.chmod(self.fake_bin, 0o755)
        self.srv = codex_side._AppServer()
        self.events = []

        self.old_env = {k: os.environ.get(k) for k in ("FAKE_SIDE_LOG", "FAKE_SIDE_HOLD")}
        os.environ["FAKE_SIDE_LOG"] = str(self.log_file)
        os.environ["FAKE_SIDE_HOLD"] = str(self.hold_file)

        self.patches = [
            mock.patch.object(codex_side, "FILE", self.side_file),
            mock.patch.object(codex_side, "CODEX_BIN", str(self.fake_bin)),
            mock.patch.object(codex_side, "_server", self.srv),
            mock.patch.object(codex_side, "_store", None),
            mock.patch.object(codex_side, "_active_turns", {}),
            mock.patch.object(codex_side, "_last_push", {}),
            mock.patch.object(codex_side, "_notify_cb", lambda ev: self.events.append(ev)),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        self.hold_file.unlink(missing_ok=True)
        self.srv.shutdown_if_idle()
        with self.srv._srv_lock:
            self.srv._stop_locked()
        for p in reversed(self.patches):
            p.stop()
        for k, v in self.old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.td.cleanup()

    def _rpc_log(self):
        if not self.log_file.exists():
            return []
        return [json.loads(ln) for ln in self.log_file.read_text(encoding="utf-8").splitlines() if ln.strip()]

    def _wait_idle(self, side_id, timeout=5):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            d = codex_side.get_side(side_id)
            if d and not d["running"]:
                return d
            time.sleep(0.03)
        return codex_side.get_side(side_id)

    def test_create_stream_resume_conclude_promote_and_delete(self):
        parent_sid = "01a26af7-c445-78f3-8c5e-c62d219f8b70"
        turn_id = "01a26afd-84e2-76c1-bce4-6f4c05043b43"

        side = codex_side.create_side(
            parent_sid=parent_sid,
            turn_n=2,
            turn_id=turn_id,
            title="缓存边界",
            topic="只讨论缓存失效策略",
            cwd=str(self.root),
        )
        sid = side["id"]
        self.assertEqual(side["parent_turn_n"], 2)
        self.assertEqual(side["parent_turn_id"], turn_id)
        # 未提升前在隐藏列表中，避免污染主会话侧栏
        self.assertIn(sid, codex_side.hidden_side_ids())
        self.assertTrue(ccnb.excluded_session({"id": sid, "cwd": str(self.root)}))

        # 确认原生 thread/fork 使用只读沙箱 + lastTurnId
        fork_call = next(x for x in self._rpc_log() if x["method"] == "thread/fork")
        self.assertEqual(fork_call["params"]["sandbox"], "read-only")
        self.assertEqual(fork_call["params"]["approvalPolicy"], "never")
        self.assertEqual(fork_call["params"]["lastTurnId"], turn_id)
        self.assertIn("只讨论缓存失效策略", fork_call["params"]["developerInstructions"])

        # 发送带引用的消息并等待流式完成
        codex_side.send_message(
            sid,
            "这里 TTL 设多少合适？",
            quotes=[{"source": "turn", "label": "#2 答", "text": "cache = LRUCache()"}],
        )
        done = self._wait_idle(sid)
        self.assertEqual(len(done["messages"]), 2)
        self.assertEqual(done["messages"][0]["quotes"][0]["label"], "#2 答")
        ast = done["messages"][1]
        self.assertEqual(ast["status"], "done")
        self.assertIn("[引用 #2 答]", ast["text"])
        self.assertEqual(ast["reasoning"], ["核对只读代码"])
        self.assertEqual(ast["tools"][0]["summary"], "rg cache src/")

        # 模拟空闲关闭 + 服务重启后重新加载：应自动调用 thread/resume
        self.assertTrue(codex_side.shutdown_if_idle())
        self.assertEqual(codex_side.active_pids(), set())
        codex_side._store = None

        codex_side.conclude_side(sid)
        done2 = self._wait_idle(sid)
        self.assertTrue(any(x["method"] == "thread/resume" and x["params"]["sandbox"] == "read-only" for x in self._rpc_log()))
        concl = done2["messages"][-1]
        self.assertTrue(concl["is_conclusion"])
        self.assertIn("缓存 TTL 设为 60s", concl["text"])

        # 提升为独立会话 → 不再隐藏
        promoted = codex_side.promote_side(sid)
        self.assertTrue(promoted["promoted"])
        self.assertNotIn(sid, codex_side.hidden_side_ids())

        # 新建第二条未提升的讨论并删除 → 应调用原生 thread/delete
        side2 = codex_side.create_side(parent_sid=parent_sid, title="临时排查", cwd=str(self.root))
        codex_side.delete_side(side2["id"])
        self.assertIsNone(codex_side.get_side(side2["id"]))
        self.assertTrue(any(x["method"] == "thread/delete" and x["params"]["threadId"] == side2["id"] for x in self._rpc_log()))

    def test_steer_and_interrupt_running_side(self):
        parent_sid = "01a26af7-c445-78f3-8c5e-c62d219f8b70"
        side = codex_side.create_side(parent_sid=parent_sid, title="阻塞测试", cwd=str(self.root))
        sid = side["id"]

        self.hold_file.write_text("hold")
        codex_side.send_message(sid, "先分析一下方案 A")
        # 等待 turn/started 记录 turn_id
        end = time.monotonic() + 3
        while time.monotonic() < end:
            if codex_side._active_turns.get(sid, {}).get("turn_id"):
                break
            time.sleep(0.02)
        self.assertTrue(codex_side.is_busy())

        # 回答中进行原生 turn/steer 引导
        codex_side.send_message(sid, "顺便考虑并发锁", mode="steer")
        self.assertTrue(any(x["method"] == "turn/steer" for x in self._rpc_log()))

        # 中断当前回答
        codex_side.stop_side(sid)
        done = self._wait_idle(sid)
        self.assertFalse(done["running"])
        self.assertTrue(any(x["method"] == "turn/interrupt" for x in self._rpc_log()))
        self.assertEqual(done["messages"][1]["status"], "interrupted")

    def test_codex_parser_extracts_turn_id_and_forked_from(self):
        rollout = self.root / "rollout-test.jsonl"
        lines = [
            {"type": "session_meta", "timestamp": "2026-12-15T00:00:00Z", "payload": {"cwd": str(self.root), "forked_from_id": "parent-uuid-1"}},
            {"type": "event_msg", "timestamp": "2026-12-15T00:00:01Z", "payload": {
                "type": "item_completed", "turn_id": "turn-uuid-1",
                "item": {"type": "UserMessage", "id": "u1", "content": [{"type": "text", "text": "第一个问题"}]},
            }},
            {"type": "event_msg", "timestamp": "2026-12-15T00:00:02Z", "payload": {
                "type": "item_completed", "turn_id": "turn-uuid-1",
                "item": {"type": "AgentMessage", "id": "a1", "content": [{"type": "text", "text": "第一个回答"}]},
            }},
        ]
        rollout.write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")
        parser = ccnb.CodexParser(rollout)
        parser.feed()
        meta, turns = parser.result()
        self.assertEqual(meta.get("forked_from"), "parent-uuid-1")
        self.assertEqual(turns[0].get("turn_id"), "turn-uuid-1")
        self.assertEqual(ccnb.lite_turn(turns[0]).get("turn_id"), "turn-uuid-1")

    def test_account_switch_cooperation_with_side_server(self):
        fake_procs = [{"pid": 44444, "comm": "codex", "argv": ["codex", "app-server"], "cmd": "codex app-server", "is_daemon": False, "open_rollouts": []}]
        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=fake_procs):
            # 空闲 side app-server 不拦切号
            p_idle = codex_accounts.inspect_processes(terms=[], side_pids={44444}, side_busy=False)
            self.assertEqual(p_idle["external"], [])
            self.assertEqual(p_idle["side_runs"], [])
            # 正在回答中的 side app-server 拦住切号
            p_busy = codex_accounts.inspect_processes(terms=[], side_pids={44444}, side_busy=True)
            self.assertEqual(len(p_busy["side_runs"]), 1)

    def test_http_api_sides_end_to_end(self):
        parent_sid = "01a26af7-c445-78f3-8c5e-c62d219f8b70"
        fake_parent = self.root / f"{parent_sid}.jsonl"
        fake_parent.write_text(json.dumps({"type": "session_meta", "payload": {"cwd": str(self.root)}}) + "\n", encoding="utf-8")

        srv = ThreadingHTTPServer(("127.0.0.1", 0), ccnb.Handler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{port}"

        def req(method, path, body=None):
            data = json.dumps(body).encode() if body is not None else None
            headers = {"Origin": base}
            if data is not None:
                headers["Content-Type"] = "application/json"
            r = Request(base + path, data=data, headers=headers, method=method)
            try:
                with urlopen(r, timeout=5) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))
            except HTTPError as e:
                try:
                    return e.code, json.loads(e.read().decode("utf-8"))
                finally:
                    e.close()

        try:
            with mock.patch.object(ccnb, "find_session", return_value=fake_parent), \
                 mock.patch.object(ccnb, "is_codex", return_value=True), \
                 mock.patch.object(ccnb, "cached_meta", return_value={"cwd": str(self.root)}), \
                 mock.patch.object(ccnb, "sync_codex_links"):
                code, created = req("POST", "/api/codex/sides", {"parent_sid": parent_sid, "turn_n": 1, "title": "接口讨论"})
                self.assertEqual(code, 200)
                sid = created["side"]["id"]

                code, listed = req("GET", f"/api/codex/sides?parent={parent_sid}")
                self.assertEqual(code, 200)
                self.assertEqual(len(listed["sides"]), 1)

                code, sent = req("POST", f"/api/codex/sides/{sid}/send", {"text": "帮我核对一下边界条件"})
                self.assertEqual(code, 200)
                self._wait_idle(sid)

                code, renamed = req("POST", f"/api/codex/sides/{sid}/rename", {"title": "边界核对"})
                self.assertEqual(code, 200)
                self.assertEqual(renamed["side"]["title"], "边界核对")

                code, deleted = req("POST", f"/api/codex/sides/{sid}/delete", {})
                self.assertEqual(code, 200)
                self.assertEqual(deleted["deleted"], sid)
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
