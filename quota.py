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

import term

FILE = Path(__file__).resolve().parent / "data" / "quota.json"
TIMEOUT = 120      # 机器忙的时候启动一个 cc 可能要一分钟
MIN_AGE = 60       # 手动刷新也不会比这更频繁
AUTO_AGE = 30 * 60  # 有网页开着悬浮球时,超过这么久自动刷新
OPEN_AGE = 5 * 60  # 打开面板时,超过这么久就刷新

_lock = threading.Lock()
_state = None      # {cli: {"windows": [...], "at": 秒, "error": str|None, "tried": 秒, "plan": str|None}}
_busy = set()      # 排队或正在查的
_no_auto = set()   # 输出认不出来(版本太老等):只在手动点时再试
_one = threading.Lock()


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
    p = _popen([term.CODEX_BIN, "app-server"], stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)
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
        sel.close()
        _kill(p)
        for f in (p.stdin, p.stdout):
            try:
                f.close()
            except OSError:
                pass


FETCH = {"claude": _claude, "codex": _codex, "agy": _agy}


def _load():
    global _state
    if _state is None:
        try:
            d = json.loads(FILE.read_text())
            _state = {k: v for k, v in d.items() if k in FETCH and isinstance(v, dict)}
        except (OSError, ValueError, AttributeError):
            _state = {}
    return _state


def _work(todo):
    for cli in todo:
        with _one:
            res = {"error": None}
            try:
                res["windows"], res["plan"] = FETCH[cli]()
                res["at"] = time.time()
                _no_auto.discard(cli)
            except Exception as e:  # noqa: BLE001  一家失败不影响别家;旧数据留着,带上错误
                res["error"] = str(e)[:200] or type(e).__name__
                if isinstance(e, Unrecognized):
                    _no_auto.add(cli)
        with _lock:
            _load()[cli] = {**_load().get(cli, {}), **res, "tried": time.time()}
            _busy.discard(cli)
            tmp = FILE.with_suffix(".tmp")
            try:
                tmp.write_text(json.dumps(_state, ensure_ascii=False))
                os.replace(tmp, FILE)
            except OSError:
                pass


def get(max_age=None, manual=False):
    """缓存的额度,马上返回。max_age:超过这么久没查过的在后台查;manual:用户点了刷新。"""
    if manual:
        max_age = MIN_AGE
    with _lock:
        st, todo = _load(), []
        have = [c for c in FETCH if shutil.which(term.CLIS[c]["bin"])]
        if max_age is not None:
            for c in have:
                if c not in _busy and (manual or c not in _no_auto) and time.time() - st.get(c, {}).get("tried", 0) >= max(MIN_AGE, max_age):
                    todo.append(c)
            _busy.update(todo)
        out = [{"id": c, "label": term.CLIS[c]["label"], "busy": c in _busy, "windows": [], **st.get(c, {})} for c in have]
    if todo:
        threading.Thread(target=_work, args=(todo,), daemon=True).start()
    return {"agents": out}
