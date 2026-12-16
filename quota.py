"""三个命令行(Claude Code / Codex / Antigravity)的账号额度,给网页上的悬浮球用。

都走它们自己的官方入口,不读它们的登录凭据,也不消耗 token:
  claude  `claude -p /usage`(本地命令,不请求模型)
  codex   `codex app-server` 的 account/rateLimits/read
  agy     `agy -p /usage --output-format json`
每次都要临时启动一个进程,所以:一次只查一个、结果缓存并存盘、刷新有最短间隔。
"""
import json
import os
import re
import selectors
import shutil
import signal
import subprocess
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import codex_accounts
import term

FILE = Path(__file__).resolve().parent / "data" / "quota.json"
TIMEOUT = 120      # 机器忙的时候启动一个 cc 可能要一分钟
MIN_AGE = 60       # 手动刷新也不会比这更频繁
AUTO_AGE = 30 * 60  # 有网页开着悬浮球时,超过这么久自动刷新
OPEN_AGE = 5 * 60  # 打开面板时,超过这么久就刷新

_lock = threading.Lock()
_state = None      # {cli: {"windows": [...], "at": 秒, "error": str|None, "tried": 秒, "plan": str|None}}
_codex_accounts = None  # {account_id: {"windows": [...], "at": 秒, "error": str|None, "tried": 秒, "plan": str|None}}
_codex_pid = None  # 正在跑 _codex() 时记录子进程 PID，避免被账号切换当成外部进程拦住
_busy = set()      # 排队或正在查的
_no_auto = set()   # 输出认不出来(版本太老等):只在手动点时再试
_one = threading.Lock()


def active_codex_pids():
    with _lock:
        return {_codex_pid} if _codex_pid else set()


class Unrecognized(RuntimeError):
    pass


def _popen(cmd, **kw):
    FILE.parent.mkdir(parents=True, exist_ok=True)
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True, cwd=str(FILE.parent),
                            env=term.clean_env(os.environ), start_new_session=True, **kw)


def _kill(p):
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    p.wait()


def _run(cmd):
    p = _popen(cmd, stdin=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        out, err = p.communicate(timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"{TIMEOUT} 秒没有返回") from None
    finally:
        _kill(p)
    if p.returncode:
        raise RuntimeError((err or out).strip()[-200:] or f"退出码 {p.returncode}")
    try:
        d = json.loads(out)
    except ValueError:
        d = None
    if not isinstance(d, dict):
        raise Unrecognized("输出不认识,可能版本太老")
    return d


def _win(name, used, reset=None, reset_text=None):
    return {"name": name, "used": round(min(100.0, max(0.0, float(used))), 1), "reset": reset, "reset_text": reset_text}


def _reset_epoch(text, now=None):
    """"Nov 30, 8pm (Asia/Singapore)" / "8:30pm (…)" → 秒;认不出返回 None(网页就原样显示文字)。"""
    m = re.match(r"^(?:([A-Z][a-z]{2}) (\d{1,2}),? (?:at )?)?(\d{1,2})(?::(\d\d))?\s*([ap]m)\s*\(([\w/+-]+)\)$", text.strip())
    if not m:
        return None
    try:
        now = datetime.fromtimestamp(now or time.time(), ZoneInfo(m.group(6)))
        t = now.replace(hour=int(m.group(3)) % 12 + (12 if m.group(5) == "pm" else 0), minute=int(m.group(4) or 0), second=0, microsecond=0)
        if m.group(1):
            t = t.replace(month=datetime.strptime(m.group(1), "%b").month, day=int(m.group(2)))
            if t < now - timedelta(days=180):  # 年底看到的明年一月
                t = t.replace(year=t.year + 1)
        elif t < now:
            t += timedelta(days=1)
        return t.timestamp()
    except (ValueError, OSError, KeyError):
        return None


_CLAUDE_NAMES = {"Current session": "5 小时", "Current week (all models)": "本周"}


def parse_claude(d):
    if d.get("num_turns"):  # 不认识 /usage 的版本会把它当成一句话发给模型
        raise Unrecognized("这个版本的 Claude Code 不支持 claude -p /usage")
    out = []
    for x in str(d.get("result") or "").splitlines():
        m = re.match(r"^(Current [^:]+):\s*(\d+(?:\.\d+)?)% used(?:\s*·\s*resets (.+))?$", x.strip())
        if m:
            wk = re.match(r"Current week \((.+)\)", m.group(1))
            name = _CLAUDE_NAMES.get(m.group(1)) or (f"本周 {wk.group(1)}" if wk else m.group(1))
            out.append(_win(name, m.group(2), _reset_epoch(m.group(3) or ""), reset_text=re.sub(r"\s*\([^)]*\)$", "", m.group(3)) if m.group(3) else None))
    if not out:
        raise Unrecognized(str(d.get("result") or "没有额度信息").strip().split("\n")[0][:160])
    return out, None


def _span(minutes):
    return {300: "5 小时", 10080: "本周"}.get(minutes) or (f"{minutes // 1440} 天" if minutes and minutes >= 1440 else f"{(minutes or 0) // 60} 小时")


def parse_codex(r):
    out, by = [], r.get("rateLimitsByLimitId") or {}
    for lid, lim in (by or {"codex": r.get("rateLimits") or {}}).items():
        pre = "" if lid == "codex" else f"{lim.get('limitName') or lid} "
        for k in ("primary", "secondary"):
            w = lim.get(k)
            if w:
                out.append(_win(pre + _span(w.get("windowDurationMins")), w.get("usedPercent") or 0, w.get("resetsAt")))
    if not out:
        raise RuntimeError("没有额度信息(用 API key 登录的没有)")
    return out, (r.get("rateLimits") or {}).get("planType")


def parse_agy(d):
    cmd = d.get("command") or {}
    if cmd.get("name") not in ("usage", "quota"):
        raise Unrecognized("这个版本的 Antigravity 不支持 agy -p /usage")
    out = []
    for g in (cmd.get("data") or {}).get("groups") or []:
        pre = re.sub(r"\s+models$", "", g.get("name") or "", flags=re.I)
        for b in sorted(g.get("buckets") or [], key=lambda b: b.get("window") != "5h"):
            if b.get("remaining_fraction") is None:
                continue
            try:
                t = datetime.fromisoformat(str(b.get("reset_time")).replace("Z", "+00:00")).timestamp()
            except ValueError:
                t = 0
            span = {"5h": "5 小时", "weekly": "本周"}.get(b.get("window"), b.get("name") or "")
            out.append(_win(f"{pre} {span}".strip(), (1 - b["remaining_fraction"]) * 100, t or None))
    if not out:
        raise RuntimeError("没有额度信息(用 API key 登录的没有)")
    return out, None


def _claude():
    return parse_claude(_run([term.CC_BIN, "-p", "/usage", "--no-session-persistence", "--output-format", "json"]))


def _agy():
    return parse_agy(_run([term.AGY_BIN, "-p", "/usage", "--output-format", "json"]))


def _codex():
    global _codex_pid
    p = _popen([term.CODEX_BIN, "app-server"], stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)
    with _lock:
        _codex_pid = p.pid
    sel = selectors.DefaultSelector()
    buf = b""
    fd = p.stdout.fileno()
    sel.register(fd, selectors.EVENT_READ)

    def send(o):
        p.stdin.write(json.dumps(o) + "\n")
        p.stdin.flush()
    try:
        send({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "meownotebook", "title": None, "version": "1"}}})
        end = time.monotonic() + TIMEOUT
        while time.monotonic() < end:
            if not sel.select(1):
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                raise RuntimeError("codex app-server 退出了")
            buf += chunk
            *lines, buf = buf.split(b"\n")
            for x in lines:
                try:
                    d = json.loads(x)
                except ValueError:
                    continue
                if d.get("id") not in (1, 2) or "method" in d:
                    continue
                if d.get("error"):
                    raise RuntimeError(str(d["error"].get("message") or d["error"])[:200])
                if d["id"] == 1:
                    send({"method": "initialized"})
                    send({"id": 2, "method": "account/rateLimits/read"})
                else:
                    return parse_codex(d.get("result") or {})
        raise RuntimeError(f"{TIMEOUT} 秒没有返回")
    finally:
        with _lock:
            if _codex_pid == p.pid:
                _codex_pid = None
        sel.close()
        _kill(p)
        for f in (p.stdin, p.stdout):
            try:
                f.close()
            except OSError:
                pass


FETCH = {"claude": _claude, "codex": _codex, "agy": _agy}


def _load():
    global _state, _codex_accounts
    if _state is None:
        try:
            d = json.loads(FILE.read_text())
            _state = {k: v for k, v in d.items() if k in FETCH and isinstance(v, dict)}
            ca = d.get("codex_accounts")
            _codex_accounts = {k: v for k, v in ca.items() if isinstance(v, dict)} if isinstance(ca, dict) else {}
        except (OSError, ValueError, AttributeError):
            _state = {}
            _codex_accounts = {}
    return _state


def _save_locked():
    payload = {**_state, "codex_accounts": _codex_accounts or {}}
    tmp = FILE.with_suffix(".tmp")
    try:
        FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(payload, ensure_ascii=False))
        os.replace(tmp, FILE)
    except OSError:
        pass


def _sync_codex_slot_locked(live_id):
    """如果 live auth.json 已经在外部（如 CLI）切到了别的账号，马上切到该账号自己的缓存，不混用旧账号额度。"""
    st = _load()
    cur = st.get("codex")
    if not live_id:
        return
    if isinstance(cur, dict) and cur.get("account_id") and cur.get("account_id") != live_id:
        cached = (_codex_accounts or {}).get(live_id)
        st["codex"] = {**cached, "account_id": live_id, "tried": 0} if cached else {"windows": [], "account_id": live_id, "tried": 0}
        _save_locked()
    elif isinstance(cur, dict) and not cur.get("account_id") and cur.get("windows"):
        cur["account_id"] = live_id
        if live_id not in (_codex_accounts or {}):
            _codex_accounts[live_id] = {k: cur[k] for k in ("windows", "plan", "at", "error") if k in cur}
            _save_locked()


def codex_account_quotas():
    with _lock:
        _load()
        return {k: dict(v) for k, v in (_codex_accounts or {}).items()}


def forget_codex_account(account_id):
    with _lock:
        _load()
        if (_codex_accounts or {}).pop(account_id, None) is not None:
            _save_locked()


def on_codex_switched(account_id, refresh=True):
    """切号后把 codex 额度槽切换到新账号缓存（若有），并立即在后台刷新一次。"""
    todo = []
    with _lock:
        st = _load()
        cached = (_codex_accounts or {}).get(account_id)
        if cached:
            st["codex"] = {**cached, "account_id": account_id, "tried": 0}
        else:
            st["codex"] = {"windows": [], "account_id": account_id, "tried": 0, "error": None}
        _save_locked()
        if refresh and "codex" not in _busy and shutil.which(term.CLIS["codex"]["bin"]):
            _busy.add("codex")
            todo.append("codex")
    if todo:
        threading.Thread(target=_work, args=(todo,), daemon=True).start()


def _work(todo):
    for cli in todo:
        acc_id = None
        stale = False
        with _one:
            res = {"error": None}
            if cli == "codex":
                live_before = codex_accounts.live_identity()
                acc_id = live_before["id"] if live_before else None
            try:
                res["windows"], res["plan"] = FETCH[cli]()
                res["at"] = time.time()
                _no_auto.discard(cli)
            except Exception as e:  # noqa: BLE001  一家失败不影响别家;旧数据留着,带上错误
                res["error"] = str(e)[:200] or type(e).__name__
                if isinstance(e, Unrecognized):
                    _no_auto.add(cli)
            if cli == "codex":
                live_after = codex_accounts.live_identity()
                after_id = live_after["id"] if live_after else None
                if acc_id != after_id:
                    stale = True
                elif acc_id:
                    res["account_id"] = acc_id
        with _lock:
            st = _load()
            if not stale:
                prev = st.get(cli, {})
                if cli == "codex" and acc_id and prev.get("account_id") and prev.get("account_id") != acc_id:
                    prev = (_codex_accounts or {}).get(acc_id, {})
                merged = {**prev, **res, "tried": time.time()}
                st[cli] = merged
                if cli == "codex" and acc_id:
                    _codex_accounts[acc_id] = {k: merged[k] for k in ("windows", "plan", "at", "error") if k in merged}
                _save_locked()
            _busy.discard(cli)


def get(max_age=None, manual=False):
    """缓存的额度,马上返回。max_age:超过这么久没查过的在后台查;manual:用户点了刷新。"""
    if manual:
        max_age = MIN_AGE
    codex_sum = codex_accounts.active_summary()
    live_codex_id = codex_sum["active"]["id"] if codex_sum.get("active") else None
    with _lock:
        st, todo = _load(), []
        _sync_codex_slot_locked(live_codex_id)
        have = [c for c in FETCH if shutil.which(term.CLIS[c]["bin"])]
        if max_age is not None:
            for c in have:
                if c not in _busy and (manual or c not in _no_auto) and time.time() - st.get(c, {}).get("tried", 0) >= max(MIN_AGE, max_age):
                    todo.append(c)
            _busy.update(todo)
        out = []
        for c in have:
            entry = {"id": c, "label": term.CLIS[c]["label"], "busy": c in _busy, "windows": [], **st.get(c, {})}
            if c == "codex":
                entry["account"] = codex_sum.get("active")
                entry["saved_accounts"] = codex_sum.get("saved_count", 0)
            out.append(entry)
    if todo:
        threading.Thread(target=_work, args=(todo,), daemon=True).start()
    return {"agents": out}
