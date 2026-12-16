"""Codex 原生侧栏讨论管理（仅 Python 标准库）。

基于 `codex app-server` 的原生协议实现：
  - `thread/fork`（带可选 `lastTurnId`）从主会话精确分叉并继承上下文；
  - 默认 `sandbox="read-only"` + `approvalPolicy="never"`：可阅读项目文件与运行只读检查命令，不修改代码、不干扰主会话开发进程；
  - 持久化绑定到主会话（`data/codex-sides.json` + Codex 原生 rollout），未「提升为独立会话」前自动隐藏于主会话列表之外；
  - 按需启动 `codex app-server`，空闲自动退出（无常驻负担），并与 `codex_accounts` 切号互斥/自动重启配合；
  - 支持流式输出、思考过程/工具调用记录、中断、引导（steer）、一键「总结结论带回主对话」、提升为主会话与彻底删除。
"""
import json
import os
import re
import shutil
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path

import term

ROOT = Path(__file__).resolve().parent
FILE = ROOT / "data" / "codex-sides.json"
CODEX_BIN = None  # 测试覆盖用；None 时使用 term.CODEX_BIN

RPC_TIMEOUT = 45
IDLE_SECONDS = 300
DELTA_PUSH_INTERVAL = 0.08
MAX_QUOTES = 10
MAX_QUOTE_CHARS = 20000

BASE_DEV_INSTRUCTIONS = (
    "你正在主会话的「侧栏讨论」分支中协助用户，目标是围绕单一子主题深入讨论并尽快得出清晰结论，"
    "方便用户把结论带回主会话，避免主会话发散。\n"
    "规则：\n"
    "1. 紧扣当前侧栏主题与用户引用的片段，不要无故发散到无关范围或顺手重设计整个项目。\n"
    "2. 绝对不要干扰主会话的代码进程：你处于只读沙箱中，可以阅读文件、搜索代码、运行只读查看命令"
    "（如 rg、git status、git diff、git log、查看文件等）核实事实，但不要尝试修改文件或运行有副作用的命令。\n"
    "3. 面向收敛：回答尽量条理清晰，必要时直接给出明确判断、利弊权衡以及可直接带回主会话的结论。"
)

CONCLUDE_PROMPT = (
    "请把本侧栏讨论收敛成一份简明、可直接带回主会话的结论，按下面结构输出（不要寒暄）：\n"
    "1. **核心结论**（2~4 条明确判断或方案）\n"
    "2. **关键依据**（涉及的文件路径、符号或事实，没有可省略）\n"
    "3. **给主会话的下一步**（主会话接下来该怎么推进，避免跑偏）"
)

_lock = threading.Lock()
_store = None          # {"version": 1, "sides": {side_id: {...}}}
_active_turns = {}     # thread_id -> live streaming state dict
_last_push = {}        # thread_id -> monotonic ts
_notify_cb = None


def set_notifier(cb):
    global _notify_cb
    _notify_cb = cb


def _notify(event):
    cb = _notify_cb
    if cb:
        try:
            cb(event)
        except Exception:  # noqa: BLE001
            pass


def _codex_bin():
    return CODEX_BIN if CODEX_BIN is not None else term.CODEX_BIN


def _clean_text(s, limit=120):
    return re.sub(r"\s+", " ", str(s or "")).strip()[:limit]


def _normalize_quotes(quotes):
    out = []
    if not isinstance(quotes, list):
        return out
    for raw in quotes[:MAX_QUOTES]:
        if not isinstance(raw, dict):
            continue
        text = str(raw.get("text") or "").strip()[:MAX_QUOTE_CHARS]
        if not text:
            continue
        item = {
            "source": str(raw.get("source") or "chat")[:24],
            "label": _clean_text(raw.get("label") or "引用", 80),
            "text": text,
        }
        if raw.get("turn_n") is not None:
            try:
                item["turn_n"] = int(raw["turn_n"])
            except (TypeError, ValueError):
                pass
        if raw.get("path"):
            item["path"] = str(raw["path"])[:300]
        if raw.get("lines"):
            item["lines"] = str(raw["lines"])[:40]
        out.append(item)
    return out


def compose_prompt(text, quotes=None):
    """把结构化引用卡片和用户输入拼成清晰的 Markdown 引用消息发给 Codex。"""
    qs = _normalize_quotes(quotes)
    blocks = []
    for q in qs:
        header = f"> [引用 {q['label']}]"
        body = "\n".join(("> " + ln) if ln else ">" for ln in q["text"].splitlines())
        blocks.append(f"{header}\n{body}")
    msg = str(text or "").strip()
    if blocks and msg:
        return "\n\n".join(blocks) + "\n\n" + msg
    if blocks:
        return "\n\n".join(blocks)
    return msg


def _build_dev_instructions(topic=None):
    t = _clean_text(topic, 240)
    if t:
        return f"{BASE_DEV_INSTRUCTIONS}\n\n当前侧栏讨论主题：{t}"
    return BASE_DEV_INSTRUCTIONS


# ---------------------------------------------------------------- 持久化注册表

def _load_locked():
    global _store
    if _store is not None:
        return _store
    try:
        data = json.loads(FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("sides"), dict):
            _store = data
        else:
            _store = {"version": 1, "sides": {}}
    except (OSError, ValueError):
        _store = {"version": 1, "sides": {}}

    # 进程重启后，上次遗留的 running 消息标成 interrupted
    dirty = False
    for side in _store["sides"].values():
        for m in side.get("messages") or ():
            if m.get("status") == "running":
                m["status"] = "interrupted"
                if not m.get("error"):
                    m["error"] = "服务已重启，上次回答已中断"
                dirty = True
    if dirty:
        _save_locked()
    return _store


def _save_locked():
    if _store is None:
        return
    FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = FILE.with_suffix(f".{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps(_store, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, FILE)
    except OSError:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def hidden_side_ids():
    """未提升为独立会话的侧栏线程 ID 集合（从主会话列表中隐藏，避免杂乱）。"""
    with _lock:
        st = _load_locked()
        return {sid for sid, row in st["sides"].items() if not row.get("promoted")}


def parent_of(side_id):
    with _lock:
        row = _load_locked()["sides"].get(side_id)
        return row.get("parent_sid") if row else None


# ---------------------------------------------------------------- 按需 codex app-server 桥

class _AppServer:
    """按需启动的 codex app-server JSON-RPC 客户端，空闲自动关闭。"""

    def __init__(self):
        self._proc = None
        self._srv_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._pending = {}      # req_id -> {"ev": Event, "res": None, "err": None}
        self._next_id = 0
        self._loaded = set()    # 当前进程已 fork/resume 加载好的 thread_id
        self._last_used = 0.0
        self._watchdog_started = False

    def pid(self):
        with self._srv_lock:
            p = self._proc
            return p.pid if p and p.poll() is None else None

    def _ensure_watchdog(self):
        if self._watchdog_started:
            return
        self._watchdog_started = True

        def loop():
            while True:
                time.sleep(30)
                with _lock:
                    busy = bool(_active_turns)
                if busy:
                    continue
                with self._srv_lock:
                    with self._pending_lock:
                        has_pending = bool(self._pending)
                    if self._proc and not has_pending and time.monotonic() - self._last_used >= IDLE_SECONDS:
                        self._stop_locked()

        threading.Thread(target=loop, daemon=True).start()

    def _start_locked(self):
        if self._proc and self._proc.poll() is None:
            return
        bin_path = _codex_bin()
        if not shutil.which(bin_path):
            raise ValueError(f"没找到 {bin_path} 命令，请先安装 Codex CLI")
        FILE.parent.mkdir(parents=True, exist_ok=True)
        env = term.clean_env(os.environ)
        env.setdefault("CODEX_HOME", str(term.CODEX_HOME))
        proc = subprocess.Popen(
            [bin_path, "app-server"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            cwd=str(FILE.parent),
            env=env,
            start_new_session=True,
        )
        self._proc = proc
        self._loaded = set()
        self._last_used = time.monotonic()
        self._ensure_watchdog()
        threading.Thread(target=self._reader, args=(proc,), daemon=True).start()

        # 完成 JSON-RPC 握手（_pending 用独立短锁，避免 _reader 回包时与 _srv_lock 互等）
        ev = threading.Event()
        with self._pending_lock:
            self._next_id = 1
            self._pending[1] = {"ev": ev, "res": None, "err": None}
        self._send_raw_locked(proc, {
            "id": 1,
            "method": "initialize",
            "params": {"clientInfo": {"name": "meownotebook-side", "title": "MeowNotebook Side", "version": "1"}},
        })
        if not ev.wait(RPC_TIMEOUT):
            with self._pending_lock:
                self._pending.pop(1, None)
            self._stop_locked()
            raise RuntimeError("codex app-server 初始化超时")
        with self._pending_lock:
            slot = self._pending.pop(1, {})
        if slot.get("err"):
            self._stop_locked()
            raise RuntimeError(f"codex app-server 初始化失败: {slot['err']}")
        self._send_raw_locked(proc, {"method": "initialized"})

    def _stop_locked(self):
        proc = self._proc
        self._proc = None
        self._loaded = set()
        if not proc:
            return
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError, OSError):
            pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                pass
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
        for f in (proc.stdin, proc.stdout):
            if f:
                try:
                    f.close()
                except OSError:
                    pass

    def shutdown_if_idle(self):
        with _lock:
            if _active_turns:
                return False
        with self._srv_lock:
            with self._pending_lock:
                if self._pending:
                    return False
            self._stop_locked()
            return True

    def _send_raw_locked(self, proc, payload):
        line = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        with self._write_lock:
            if not proc.stdin:
                raise RuntimeError("codex app-server stdin 已关闭")
            proc.stdin.write(line)
            proc.stdin.flush()

    def request(self, method, params=None, timeout=RPC_TIMEOUT):
        with self._srv_lock:
            self._start_locked()
            proc = self._proc
            ev = threading.Event()
            with self._pending_lock:
                self._next_id += 1
                req_id = self._next_id
                self._pending[req_id] = {"ev": ev, "res": None, "err": None}
            self._last_used = time.monotonic()
            msg = {"id": req_id, "method": method}
            if params is not None:
                msg["params"] = params
            try:
                self._send_raw_locked(proc, msg)
            except OSError as exc:
                with self._pending_lock:
                    self._pending.pop(req_id, None)
                self._stop_locked()
                raise RuntimeError(f"发送请求到 codex app-server 失败: {exc}") from None

        if not ev.wait(timeout):
            with self._pending_lock:
                self._pending.pop(req_id, None)
            raise RuntimeError(f"codex app-server 请求超时 ({method})")

        with self._pending_lock:
            slot = self._pending.pop(req_id, None) or {}
        with self._srv_lock:
            self._last_used = time.monotonic()
        if slot.get("err") is not None:
            err = slot["err"]
            msg_s = err.get("message") if isinstance(err, dict) else str(err)
            raise RuntimeError(str(msg_s or err)[:300])
        return slot.get("res") or {}

    def mark_loaded(self, thread_id):
        with self._srv_lock:
            self._loaded.add(thread_id)

    def unmark_loaded(self, thread_id):
        with self._srv_lock:
            self._loaded.discard(thread_id)

    def is_loaded(self, thread_id):
        with self._srv_lock:
            return bool(self._proc and self._proc.poll() is None and thread_id in self._loaded)

    def _reader(self, proc):
        fd = proc.stdout.fileno()
        buf = b""
        try:
            while True:
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                buf += chunk
                *lines, buf = buf.split(b"\n")
                for raw in lines:
                    if not raw.strip():
                        continue
                    try:
                        msg = json.loads(raw.decode("utf-8", "replace"))
                    except ValueError:
                        continue
                    if not isinstance(msg, dict):
                        continue
                    if "id" in msg and "method" not in msg:
                        with self._pending_lock:
                            slot = self._pending.get(msg["id"])
                            if slot:
                                if "error" in msg and msg["error"] is not None:
                                    slot["err"] = msg["error"]
                                else:
                                    slot["res"] = msg.get("result")
                                slot["ev"].set()
                    elif "id" in msg and "method" in msg:
                        # 侧栏运行在非交互只读模式，如有服务器反向审批请求，安全拒绝以免卡死
                        try:
                            self._send_raw_locked(proc, {
                                "id": msg["id"],
                                "error": {"code": -32601, "message": "Side discussion runs in non-interactive read-only mode"},
                            })
                        except OSError:
                            pass
                    elif "method" in msg:
                        _on_notification(msg["method"], msg.get("params") or {})
        except OSError:
            pass
        finally:
            with self._srv_lock:
                is_current = self._proc is proc
                if is_current:
                    self._proc = None
                    self._loaded = set()
            if is_current:
                with self._pending_lock:
                    for slot in self._pending.values():
                        slot["err"] = "codex app-server 已退出"
                        slot["ev"].set()
                _fail_all_active("codex app-server 意外退出")


_server = _AppServer()


def active_pids():
    pid = _server.pid()
    return {pid} if pid else set()


def is_busy():
    with _lock:
        return bool(_active_turns)


def shutdown_if_idle():
    return _server.shutdown_if_idle()


# ---------------------------------------------------------------- 流式事件处理

def _rebuild_assistant_message_locked(state, msg):
    final_parts = []
    process_parts = []
    for iid in state["agent_order"]:
        it = state["agent_items"].get(iid) or {}
        txt = (it.get("text") or "").strip()
        if not txt:
            continue
        if it.get("phase") == "commentary":
            process_parts.append(txt)
        else:
            final_parts.append(txt)
    if final_parts:
        msg["text"] = "\n\n".join(final_parts)
        msg["process"] = process_parts
    elif process_parts:
        # 尚未输出 final_answer 时，先展示当前过程文字；后续 final_answer 出现时自然折叠进 process
        msg["text"] = process_parts[-1]
        msg["process"] = process_parts[:-1]
    else:
        msg["text"] = ""
        msg["process"] = []

    reasons = []
    for iid in state["reasoning_order"]:
        parts = state["reasoning_items"].get(iid) or {}
        joined = "\n\n".join(v.strip() for _, v in sorted(parts.items()) if v and v.strip())
        if joined:
            reasons.append(joined)
    msg["reasoning"] = reasons
    msg["tools"] = [state["tools"][iid] for iid in state["tool_order"] if iid in state["tools"]]


def _emit_side_event(parent_sid, side_id, force=False, kind="update"):
    now = time.monotonic()
    if not force and now - _last_push.get(side_id, 0) < DELTA_PUSH_INTERVAL:
        return
    _last_push[side_id] = now
    _notify({"parent_sid": parent_sid, "side_id": side_id, "kind": kind})


def _fail_all_active(reason):
    events = []
    with _lock:
        st = _load_locked()
        for tid, state in list(_active_turns.items()):
            side = st["sides"].get(tid)
            if side and 0 <= state["msg_idx"] < len(side["messages"]):
                m = side["messages"][state["msg_idx"]]
                if m.get("status") == "running":
                    m["status"] = "error"
                    m["error"] = reason
                    side["updated_at"] = time.time()
                    events.append((side["parent_sid"], tid))
            _active_turns.pop(tid, None)
        if events:
            _save_locked()
    for psid, sid in events:
        _emit_side_event(psid, sid, force=True, kind="done")


def _tool_summary(item):
    t = item.get("type")
    if t == "commandExecution":
        cmd = item.get("command")
        if isinstance(cmd, list):
            cmd = " ".join(str(x) for x in cmd)
        return "command", _clean_text(cmd or "执行只读命令", 160)
    if t == "webSearch":
        return "web", _clean_text(item.get("query") or "联网搜索", 160)
    if t == "mcpToolCall":
        srv = item.get("server") or ""
        tool = item.get("tool") or ""
        return "mcp", _clean_text(f"{srv}.{tool}".strip(".") or "MCP 工具", 160)
    if t == "imageView":
        return "image", _clean_text(item.get("path") or "查看图片", 160)
    if t == "fileChange":
        return "file", "文件改动"
    return None, None


def _on_notification(method, params):
    tid = params.get("threadId")
    if not tid:
        return
    parent_sid = None
    force = False
    kind = "delta"

    with _lock:
        state = _active_turns.get(tid)
        side = _load_locked()["sides"].get(tid)
        if not state or not side or not (0 <= state["msg_idx"] < len(side["messages"])):
            return
        msg = side["messages"][state["msg_idx"]]
        parent_sid = side["parent_sid"]

        if method == "turn/started":
            turn = params.get("turn") or {}
            if turn.get("id"):
                state["turn_id"] = turn["id"]
                msg["turn_id"] = turn["id"]
            force = True
            kind = "started"
        elif method == "item/started":
            item = params.get("item") or {}
            itype = item.get("type")
            iid = item.get("id") or str(uuid.uuid4())
            if itype == "agentMessage":
                if iid not in state["agent_items"]:
                    state["agent_order"].append(iid)
                    state["agent_items"][iid] = {"text": str(item.get("text") or ""), "phase": item.get("phase")}
                elif item.get("phase"):
                    state["agent_items"][iid]["phase"] = item.get("phase")
            elif itype == "reasoning":
                if iid not in state["reasoning_items"]:
                    state["reasoning_order"].append(iid)
                    state["reasoning_items"][iid] = {}
            else:
                tkind, tsum = _tool_summary(item)
                if tkind:
                    if iid not in state["tools"]:
                        state["tool_order"].append(iid)
                    state["tools"][iid] = {"kind": tkind, "summary": tsum, "status": "running"}
                    _rebuild_assistant_message_locked(state, msg)
                    force = True
        elif method == "item/agentMessage/delta":
            iid = params.get("itemId") or "default"
            if iid not in state["agent_items"]:
                state["agent_order"].append(iid)
                state["agent_items"][iid] = {"text": "", "phase": None}
            state["agent_items"][iid]["text"] += str(params.get("delta") or "")
            _rebuild_assistant_message_locked(state, msg)
        elif method in ("item/reasoning/summaryTextDelta", "item/reasoning/textDelta"):
            iid = params.get("itemId") or "r-default"
            idx = int(params.get("summaryIndex") or 0)
            if iid not in state["reasoning_items"]:
                state["reasoning_order"].append(iid)
                state["reasoning_items"][iid] = {}
            state["reasoning_items"][iid][idx] = state["reasoning_items"][iid].get(idx, "") + str(params.get("delta") or "")
            _rebuild_assistant_message_locked(state, msg)
        elif method == "item/completed":
            item = params.get("item") or {}
            itype = item.get("type")
            iid = item.get("id")
            if itype == "agentMessage" and iid:
                if iid not in state["agent_items"]:
                    state["agent_order"].append(iid)
                state["agent_items"][iid] = {
                    "text": str(item.get("text") or (state["agent_items"].get(iid) or {}).get("text") or ""),
                    "phase": item.get("phase") or (state["agent_items"].get(iid) or {}).get("phase"),
                }
                _rebuild_assistant_message_locked(state, msg)
                force = True
            elif itype == "reasoning" and iid:
                summary = item.get("summary")
                if isinstance(summary, list) and summary:
                    if iid not in state["reasoning_items"]:
                        state["reasoning_order"].append(iid)
                    state["reasoning_items"][iid] = {i: str(x) for i, x in enumerate(summary) if x}
                    _rebuild_assistant_message_locked(state, msg)
            else:
                tkind, tsum = _tool_summary(item)
                if tkind and iid:
                    if iid not in state["tools"]:
                        state["tool_order"].append(iid)
                    st_val = str(item.get("status") or "completed")
                    entry = {"kind": tkind, "summary": tsum, "status": st_val}
                    if item.get("exitCode") is not None:
                        entry["exit_code"] = item["exitCode"]
                    state["tools"][iid] = entry
                    _rebuild_assistant_message_locked(state, msg)
                    force = True
        elif method == "error":
            if not params.get("willRetry"):
                err = params.get("error")
                msg["error"] = str(err.get("message") if isinstance(err, dict) else err)[:300]
                force = True
        elif method == "turn/completed":
            turn = params.get("turn") or {}
            _rebuild_assistant_message_locked(state, msg)
            tstatus = str(turn.get("status") or "completed")
            terr = turn.get("error")
            if terr:
                msg["status"] = "error"
                msg["error"] = str(terr.get("message") if isinstance(terr, dict) else terr)[:300]
            elif tstatus == "interrupted":
                msg["status"] = "interrupted"
            elif tstatus in ("failed", "error"):
                msg["status"] = "error"
                msg["error"] = msg.get("error") or "本轮回答失败"
            else:
                msg["status"] = "done"
            side["updated_at"] = time.time()
            _active_turns.pop(tid, None)
            _save_locked()
            force = True
            kind = "done"
        else:
            return

    if parent_sid:
        _emit_side_event(parent_sid, tid, force=force, kind=kind)


# ---------------------------------------------------------------- 公开 API

def _side_summary(row):
    sid = row["id"]
    msgs = row.get("messages") or []
    running = sid in _active_turns
    last_concl = next((m for m in reversed(msgs) if m.get("role") == "assistant" and m.get("is_conclusion") and m.get("status") == "done"), None)
    return {
        "id": sid,
        "parent_sid": row["parent_sid"],
        "parent_turn_n": row.get("parent_turn_n"),
        "parent_turn_id": row.get("parent_turn_id"),
        "title": row.get("title") or "侧栏讨论",
        "topic": row.get("topic") or "",
        "cwd": row.get("cwd") or "",
        "model": row.get("model"),
        "effort": row.get("effort"),
        "promoted": bool(row.get("promoted")),
        "created_at": row.get("created_at") or 0,
        "updated_at": row.get("updated_at") or 0,
        "message_count": sum(1 for m in msgs if m.get("role") == "user"),
        "running": running,
        "has_conclusion": bool(last_concl),
    }


def _side_detail(row):
    return {**_side_summary(row), "messages": [dict(m) for m in (row.get("messages") or [])]}


def list_sides(parent_sid):
    with _lock:
        st = _load_locked()
        rows = [r for r in st["sides"].values() if r.get("parent_sid") == parent_sid]
        rows.sort(key=lambda r: (-(r.get("updated_at") or 0), -(r.get("created_at") or 0)))
        return [_side_summary(r) for r in rows]


def get_side(side_id):
    with _lock:
        row = _load_locked()["sides"].get(side_id)
        if not row:
            return None
        return _side_detail(row)


def _ensure_resumed(row):
    side_id = row["id"]
    if _server.is_loaded(side_id):
        return
    params = {
        "threadId": side_id,
        "excludeTurns": True,
        "sandbox": "read-only",
        "approvalPolicy": "never",
        "developerInstructions": _build_dev_instructions(row.get("topic") or row.get("title")),
    }
    if row.get("cwd") and os.path.isdir(row["cwd"]):
        params["cwd"] = row["cwd"]
    if row.get("model"):
        params["model"] = row["model"]
    _server.request("thread/resume", params)
    _server.mark_loaded(side_id)


def create_side(
    parent_sid,
    turn_n=None,
    turn_id=None,
    title=None,
    topic=None,
    cwd=None,
    model=None,
    effort=None,
    initial_text=None,
    initial_quotes=None,
):
    """通过 Codex 原生 `thread/fork` 创建绑定主会话的只读侧栏讨论。"""
    if not re.fullmatch(r"[0-9a-f-]{8,64}", str(parent_sid or "")):
        raise ValueError("无效的 Codex 主会话 ID")
    clean_topic = _clean_text(topic, 240)
    quotes = _normalize_quotes(initial_quotes)
    fallback_title = clean_topic or _clean_text(initial_text, 36) or (
        f"讨论 {quotes[0]['label']}" if quotes else (f"从 #{turn_n} 分叉" if turn_n else "侧栏讨论")
    )
    clean_title = _clean_text(title, 60) or fallback_title

    params = {
        "threadId": parent_sid,
        "ephemeral": False,
        "excludeTurns": True,
        "sandbox": "read-only",
        "approvalPolicy": "never",
        "developerInstructions": _build_dev_instructions(clean_topic or clean_title),
    }
    if turn_id:
        params["lastTurnId"] = str(turn_id).strip()
    if cwd and os.path.isdir(cwd):
        params["cwd"] = cwd
    if model:
        params["model"] = str(model).strip()

    try:
        res = _server.request("thread/fork", params)
    except RuntimeError as exc:
        # 若指定的 lastTurnId 正在生成中导致 Codex 拒绝精确截断，回退到最新已完成状态并提示
        if turn_id and ("in progress" in str(exc).lower() or "not found" in str(exc).lower()):
            params.pop("lastTurnId", None)
            res = _server.request("thread/fork", params)
            turn_id = None
        else:
            raise

    th = res.get("thread") or {}
    side_id = th.get("id")
    if not side_id:
        raise RuntimeError("Codex thread/fork 未返回新线程 ID")
    _server.mark_loaded(side_id)

    try:
        _server.request("thread/name/set", {"threadId": side_id, "name": f"侧栏 · {clean_title}"}, timeout=10)
    except Exception:  # noqa: BLE001
        pass

    now = time.time()
    row = {
        "id": side_id,
        "parent_sid": parent_sid,
        "parent_turn_n": int(turn_n) if turn_n is not None else None,
        "parent_turn_id": turn_id or None,
        "title": clean_title,
        "topic": clean_topic,
        "cwd": th.get("cwd") or cwd or "",
        "model": model or None,
        "effort": effort or None,
        "promoted": False,
        "created_at": now,
        "updated_at": now,
        "messages": [],
    }
    with _lock:
        st = _load_locked()
        st["sides"][side_id] = row
        _save_locked()
    _emit_side_event(parent_sid, side_id, force=True, kind="created")

    if (initial_text and str(initial_text).strip()) or quotes:
        return send_message(side_id, initial_text or "", quotes=quotes, model=model, effort=effort)
    return _side_detail(row)


def send_message(
    side_id,
    text,
    quotes=None,
    model=None,
    effort=None,
    mode="send",
    is_conclusion=False,
    display_text=None,
):
    """向侧栏讨论发送消息（或正在回答中执行原生 turn/steer 引导）。"""
    qs = _normalize_quotes(quotes)
    prompt = compose_prompt(text, qs)
    if not prompt:
        raise ValueError("消息内容不能为空")

    with _lock:
        st = _load_locked()
        row = st["sides"].get(side_id)
        if not row:
            raise ValueError("找不到这个侧栏讨论")
        active = _active_turns.get(side_id)
        if active and mode != "steer":
            raise ValueError("这条侧栏讨论正在回答中，请等待完成、点击停止，或使用引导插入")
        if model is not None:
            row["model"] = model or None
        if effort is not None:
            row["effort"] = effort or None
        row_copy = dict(row)

    _ensure_resumed(row_copy)

    now = time.time()
    user_msg = {
        "id": uuid.uuid4().hex[:12],
        "role": "user",
        "text": str(display_text if display_text is not None else (text or "")).strip(),
        "quotes": qs,
        "is_conclusion_req": bool(is_conclusion),
        "ts": now,
    }

    if active and mode == "steer":
        expected_tid = active.get("turn_id")
        if not expected_tid:
            raise ValueError("当前轮次刚启动，请稍等半秒再引导")
        _server.request("turn/steer", {
            "threadId": side_id,
            "expectedTurnId": expected_tid,
            "input": [{"type": "text", "text": prompt}],
        })
        with _lock:
            row = _load_locked()["sides"][side_id]
            row["messages"].append({**user_msg, "steered": True})
            row["updated_at"] = now
            _save_locked()
            detail = _side_detail(row)
        _emit_side_event(row_copy["parent_sid"], side_id, force=True, kind="steer")
        return detail

    assistant_msg = {
        "id": uuid.uuid4().hex[:12],
        "turn_id": None,
        "role": "assistant",
        "text": "",
        "process": [],
        "reasoning": [],
        "tools": [],
        "status": "running",
        "error": None,
        "is_conclusion": bool(is_conclusion),
        "ts": now,
    }

    with _lock:
        row = _load_locked()["sides"][side_id]
        if side_id in _active_turns:
            raise ValueError("这条侧栏讨论正在回答中")
        row["messages"].append(user_msg)
        row["messages"].append(assistant_msg)
        msg_idx = len(row["messages"]) - 1
        row["updated_at"] = now
        if row.get("title") in ("侧栏讨论", "") or (row.get("title") or "").startswith("从 #"):
            auto_t = _clean_text(text, 36)
            if auto_t and not is_conclusion:
                row["title"] = auto_t
        _active_turns[side_id] = {
            "turn_id": None,
            "msg_idx": msg_idx,
            "agent_order": [],
            "agent_items": {},
            "reasoning_order": [],
            "reasoning_items": {},
            "tool_order": [],
            "tools": {},
        }
        _save_locked()

    turn_params = {
        "threadId": side_id,
        "input": [{"type": "text", "text": prompt}],
        "approvalPolicy": "never",
        "sandboxPolicy": {"type": "readOnly"},
    }
    if row_copy.get("model"):
        turn_params["model"] = row_copy["model"]
    if row_copy.get("effort"):
        turn_params["effort"] = row_copy["effort"]

    try:
        res = _server.request("turn/start", turn_params)
    except Exception as exc:  # noqa: BLE001
        with _lock:
            _active_turns.pop(side_id, None)
            row = _load_locked()["sides"].get(side_id)
            if row and 0 <= msg_idx < len(row["messages"]):
                row["messages"][msg_idx]["status"] = "error"
                row["messages"][msg_idx]["error"] = str(exc)[:300]
                _save_locked()
        _emit_side_event(row_copy["parent_sid"], side_id, force=True, kind="error")
        raise

    turn = res.get("turn") or {}
    with _lock:
        st_active = _active_turns.get(side_id)
        if st_active and turn.get("id"):
            st_active["turn_id"] = turn["id"]
        row = _load_locked()["sides"][side_id]
        if 0 <= msg_idx < len(row["messages"]) and turn.get("id"):
            row["messages"][msg_idx]["turn_id"] = turn["id"]
        _save_locked()
        detail = _side_detail(row)
    _emit_side_event(row_copy["parent_sid"], side_id, force=True, kind="started")
    return detail


def conclude_side(side_id):
    """在侧栏发起一轮收敛总结，产出可直接带回主对话的结论卡片。"""
    with _lock:
        row = _load_locked()["sides"].get(side_id)
        if not row:
            raise ValueError("找不到这个侧栏讨论")
        if not row.get("messages"):
            raise ValueError("先在侧栏讨论一轮，再总结结论")
    return send_message(
        side_id,
        CONCLUDE_PROMPT,
        is_conclusion=True,
        display_text="✦ 总结本侧栏结论（用于带回主对话）",
    )


def stop_side(side_id):
    with _lock:
        row = _load_locked()["sides"].get(side_id)
        if not row:
            raise ValueError("找不到这个侧栏讨论")
        active = _active_turns.get(side_id)
        tid = active.get("turn_id") if active else None
    if not active:
        return get_side(side_id)
    if tid:
        try:
            _server.request("turn/interrupt", {"threadId": side_id, "turnId": tid}, timeout=10)
        except Exception:  # noqa: BLE001
            pass
    return get_side(side_id)


def rename_side(side_id, title=None, topic=None):
    with _lock:
        st = _load_locked()
        row = st["sides"].get(side_id)
        if not row:
            raise ValueError("找不到这个侧栏讨论")
        if title is not None:
            clean = _clean_text(title, 60)
            if not clean:
                raise ValueError("主题名不能为空")
            row["title"] = clean
        if topic is not None:
            row["topic"] = _clean_text(topic, 240)
        row["updated_at"] = time.time()
        _save_locked()
        parent_sid = row["parent_sid"]
        new_title = row["title"]
        detail = _side_detail(row)
    if _server.is_loaded(side_id):
        try:
            _server.request("thread/name/set", {"threadId": side_id, "name": f"侧栏 · {new_title}"}, timeout=10)
        except Exception:  # noqa: BLE001
            pass
    _emit_side_event(parent_sid, side_id, force=True, kind="renamed")
    return detail


def promote_side(side_id):
    """把侧栏讨论提升为正式的独立 Codex 会话（出现在左侧主会话列表，可自由读写继续）。"""
    with _lock:
        st = _load_locked()
        row = st["sides"].get(side_id)
        if not row:
            raise ValueError("找不到这个侧栏讨论")
        row["promoted"] = True
        row["updated_at"] = time.time()
        _save_locked()
        parent_sid = row["parent_sid"]
        title = row["title"]
        detail = _side_detail(row)
    try:
        _server.request("thread/name/set", {"threadId": side_id, "name": title}, timeout=10)
    except Exception:  # noqa: BLE001
        pass
    _emit_side_event(parent_sid, side_id, force=True, kind="promoted")
    return detail


def delete_side(side_id):
    """删除侧栏讨论并清理对应的原生 Codex fork 线程（如果尚未提升为独立会话）。"""
    with _lock:
        st = _load_locked()
        row = st["sides"].get(side_id)
        if not row:
            raise ValueError("找不到这个侧栏讨论")
        active = _active_turns.pop(side_id, None)
        promoted = bool(row.get("promoted"))
        parent_sid = row["parent_sid"]
        st["sides"].pop(side_id, None)
        _save_locked()

    if active and active.get("turn_id"):
        try:
            _server.request("turn/interrupt", {"threadId": side_id, "turnId": active["turn_id"]}, timeout=5)
        except Exception:  # noqa: BLE001
            pass
    if not promoted:
        try:
            _server.request("thread/delete", {"threadId": side_id}, timeout=10)
        except Exception:  # noqa: BLE001
            pass
    _server.unmark_loaded(side_id)
    _emit_side_event(parent_sid, side_id, force=True, kind="deleted")
    return {"ok": True, "deleted": side_id, "parent_sid": parent_sid}
