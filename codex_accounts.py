"""Codex 多账号切换管理（仅 Python 标准库，只操作 auth.json，不修改 config.toml）。

遵循安全切换顺序：
  1. 只读检查 $CODEX_HOME/config.toml 的 cli_auth_credentials_store（仅允许 file 或未设置）。
  2. 获取排他文件锁，串行化所有同步/切换/导入操作。
  3. 切换前把当前 live auth.json 的最新 token 同步回存档（未存档则自动备份），防止 OAuth refresh token 轮换丢失。
  4. 检测正在运行的 codex 进程（区分 MeowNotebook 内 tmux 终端、群聊任务、app-server daemon 与外部进程）。
  5. 原子写入目标快照（0600 权限 + fsync + os.replace，拒绝覆盖符号链接）。
  6. 如有运行中的 codex app-server daemon，自动执行 daemon restart。

新增账号通过在独立临时 CODEX_HOME 中运行 `codex login --device-auth` 完成，不改动当前 live 登录。
"""
import base64
import contextlib
import fcntl
import hashlib
import json
import os
import re
import select
import shutil
import signal
import subprocess
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

try:
    import tomllib
except ImportError:  # Python < 3.11 兜底
    tomllib = None

import term

ROOT = Path(__file__).resolve().parent
STORE_DIR = ROOT / "data" / "codex-accounts"
CODEX_HOME = None  # 测试覆盖用；None 时使用 term.CODEX_HOME
CODEX_BIN = None   # 测试覆盖用；None 时使用 term.CODEX_BIN

LOGIN_TIMEOUT = 15 * 60
STOP_TIMEOUT = 6.0
DAEMON_RESTART_TIMEOUT = 15

_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_URL_RE = re.compile(r"https://[^\s<>\"']+")
_CODE_RE = re.compile(r"\b([A-Z0-9]{3,8}-[A-Z0-9]{3,8})\b")
_ROLLOUT_RE = re.compile(r"rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$")
_AUTH_CLAIM = "https://api.openai.com/auth"

_notify_cb = None
_login_lock = threading.Lock()
_login_job = None


class SwitchBlockedError(RuntimeError):
    """检测到正在运行的 Codex 进程，拒绝直接替换 auth.json。"""

    def __init__(self, message, processes, can_stop_notebook=False):
        super().__init__(message)
        self.processes = processes
        self.can_stop_notebook = can_stop_notebook


def set_notifier(cb):
    global _notify_cb
    _notify_cb = cb


def _notify():
    cb = _notify_cb
    if cb:
        try:
            cb()
        except Exception:  # noqa: BLE001
            pass


def _codex_home():
    return Path(CODEX_HOME if CODEX_HOME is not None else term.CODEX_HOME).expanduser()


def _codex_bin():
    return CODEX_BIN if CODEX_BIN is not None else term.CODEX_BIN


def _auth_path():
    return _codex_home() / "auth.json"


def _config_path():
    return _codex_home() / "config.toml"


def _index_path():
    return STORE_DIR / "index.json"


def _snapshots_dir():
    return STORE_DIR / "snapshots"


def _snapshot_path(acc_id):
    if not re.fullmatch(r"[0-9a-f]{12,64}", str(acc_id or "")):
        raise ValueError("无效的账号 ID")
    return _snapshots_dir() / f"{acc_id}.auth.json"


def _ensure_store():
    STORE_DIR.mkdir(parents=True, exist_ok=True)
    _snapshots_dir().mkdir(parents=True, exist_ok=True)
    for d in (STORE_DIR, _snapshots_dir()):
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass


@contextlib.contextmanager
def _exclusive_lock(blocking=True):
    _ensure_store()
    lock_path = STORE_DIR / ".lock"
    fd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            os.chmod(lock_path, 0o600)
        except OSError:
            pass
        flags = fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB)
        try:
            fcntl.flock(fd, flags)
        except BlockingIOError:
            raise RuntimeError("另一个 Codex 账号操作正在进行中，请稍后重试") from None
        try:
            yield
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
    finally:
        os.close(fd)


def _fsync_dir(path):
    try:
        dfd = os.open(str(path), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass


def _atomic_write_json(path: Path, data: dict):
    """以 0600 权限原子写入 JSON 文件：临时文件 + fsync + os.replace，绝不覆盖符号链接。"""
    if path.is_symlink():
        raise RuntimeError(f"拒绝覆盖符号链接: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    tmp = path.parent / f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        view = memoryview(payload)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        os.fsync(fd)
        os.close(fd)
        fd = -1
        if path.is_symlink():
            raise RuntimeError(f"拒绝覆盖符号链接: {path}")
        os.replace(tmp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        _fsync_dir(path.parent)
    except BaseException:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _read_json(path: Path):
    if not path.exists():
        return None
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RuntimeError(f"无法读取 {path}: {exc}") from None
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise RuntimeError(f"{path.name} 不是合法的 JSON: {exc}") from None
    if not isinstance(data, dict):
        raise RuntimeError(f"{path.name} 格式异常（顶层不是 JSON 对象）")
    return data


def _read_top_toml_key(text, key):
    if tomllib is not None:
        cfg = tomllib.loads(text)
        return cfg.get(key)
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if s.startswith("["):
            break
        m = re.match(rf"^{re.escape(key)}\s*=\s*(.+)$", s)
        if m:
            val = m.group(1).split("#", 1)[0].strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                return val[1:-1]
            return val
    return None


def check_store():
    """只读检查 $CODEX_HOME/config.toml 的凭据存储模式，绝不修改 config.toml。"""
    cfg_path = _config_path()
    if not cfg_path.exists():
        return {"mode": "file", "ok": True, "error": None}
    try:
        text = cfg_path.read_text(encoding="utf-8")
        mode = _read_top_toml_key(text, "cli_auth_credentials_store")
    except Exception as exc:  # noqa: BLE001
        return {"mode": "unknown", "ok": False, "error": f"无法解析 {cfg_path}: {exc}"}
    if mode is None or mode == "file":
        return {"mode": "file", "ok": True, "error": None}
    mode_s = str(mode)
    return {
        "mode": mode_s,
        "ok": False,
        "error": (
            f"Codex 当前凭据存储模式为 {mode_s!r}，只支持 file 模式。"
            f"请在 {cfg_path} 顶部设置 cli_auth_credentials_store = \"file\"（MeowNotebook 不会修改 config.toml）。"
        ),
    }


def _decode_jwt_payload(token):
    if not isinstance(token, str) or token.count(".") < 2:
        return {}
    try:
        part = token.split(".")[1]
        part += "=" * (-len(part) % 4)
        raw = base64.urlsafe_b64decode(part.encode("ascii"))
        claims = json.loads(raw.decode("utf-8"))
        return claims if isinstance(claims, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def _parse_iso_ts(value):
    if not isinstance(value, str) or not value.strip():
        return 0.0
    s = value.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return 0.0


def _auth_freshness(data):
    """比较同一账号两份 auth.json 的新旧程度，避免用旧快照覆盖新刷新出来的 refresh token。"""
    if not isinstance(data, dict):
        return (0.0, 0.0)
    lr = _parse_iso_ts(data.get("last_refresh"))
    tokens = data.get("tokens") if isinstance(data.get("tokens"), dict) else {}
    iat = 0.0
    for k in ("access_token", "id_token"):
        claims = _decode_jwt_payload(tokens.get(k))
        v = claims.get("iat")
        if isinstance(v, (int, float)) and float(v) > iat:
            iat = float(v)
    return (lr, iat)


def parse_auth(data):
    """提取非敏感账号身份元数据；绝不返回任何 token 或 API key 原文。"""
    if not isinstance(data, dict):
        raise ValueError("auth.json 格式无效")
    tokens = data.get("tokens") if isinstance(data.get("tokens"), dict) else {}
    api_key = data.get("OPENAI_API_KEY")
    api_key = api_key.strip() if isinstance(api_key, str) else ""

    id_claims = _decode_jwt_payload(tokens.get("id_token"))
    access_claims = _decode_jwt_payload(tokens.get("access_token"))
    auth_claim = id_claims.get(_AUTH_CLAIM)
    if not isinstance(auth_claim, dict):
        auth_claim = access_claims.get(_AUTH_CLAIM) if isinstance(access_claims.get(_AUTH_CLAIM), dict) else {}

    user_id = str(
        auth_claim.get("chatgpt_user_id")
        or auth_claim.get("user_id")
        or id_claims.get("sub")
        or access_claims.get("sub")
        or ""
    ).strip()
    account_id = str(
        tokens.get("account_id")
        or auth_claim.get("chatgpt_account_id")
        or ""
    ).strip()
    email = str(id_claims.get("email") or access_claims.get("email") or "").strip()
    name = str(id_claims.get("name") or "").strip()
    plan = str(auth_claim.get("chatgpt_plan_type") or "").strip()
    auth_mode = str(data.get("auth_mode") or ("chatgpt" if tokens else ("apikey" if api_key else ""))).strip()
    last_refresh = str(data.get("last_refresh") or "").strip()

    has_oauth = bool(tokens and any(tokens.get(k) for k in ("id_token", "access_token", "refresh_token", "account_id")))
    if has_oauth and (user_id or account_id):
        identity = f"oauth:{user_id}::{account_id}"
    elif has_oauth and email:
        identity = f"oauth-email:{email.lower()}::{account_id}"
    elif api_key:
        identity = f"apikey:{hashlib.sha256(api_key.encode('utf-8')).hexdigest()[:16]}"
    else:
        raise ValueError("auth.json 中没有有效的 ChatGPT 登录凭据或 API Key")

    acc_id = hashlib.sha256(identity.encode("utf-8")).hexdigest()[:12]
    if email:
        default_label = email
    elif name:
        default_label = name
    elif api_key:
        default_label = f"API Key (…{api_key[-4:]})" if len(api_key) >= 4 else "API Key"
    else:
        default_label = f"Codex ({acc_id[:6]})"

    return {
        "id": acc_id,
        "identity": identity,
        "default_label": default_label,
        "email": email,
        "name": name,
        "plan": plan,
        "auth_mode": auth_mode or "chatgpt",
        "account_id": account_id,
        "account_id_short": account_id[-6:] if len(account_id) > 6 else account_id,
        "user_id": user_id,
        "last_refresh": last_refresh,
    }


def live_identity():
    """快速读取当前 live auth.json 的非敏感身份信息，不存在或无效时返回 None。"""
    try:
        data = _read_json(_auth_path())
        return parse_auth(data) if data else None
    except Exception:  # noqa: BLE001
        return None


def active_summary():
    """给悬浮球额度栏用的轻量摘要（不扫进程、不写文件）。"""
    live = live_identity()
    idx = _load_index_locked()
    accs = {k: v for k, v in idx["accounts"].items() if _snapshot_path(k).exists()}
    if not live:
        return {"active": None, "saved_count": len(accs)}
    saved = live["id"] in accs
    meta = accs[live["id"]] if saved else live
    return {
        "active": {
            "id": meta["id"],
            "label": meta.get("label") or meta.get("default_label") or meta.get("email") or meta["id"],
            "email": meta.get("email") or "",
            "plan": meta.get("plan") or "",
            "auth_mode": meta.get("auth_mode") or "chatgpt",
            "account_id_short": meta.get("account_id_short") or "",
            "saved": saved,
        },
        "saved_count": len(accs),
    }


def _load_index_locked():
    p = _index_path()
    if not p.exists():
        return {"version": 1, "accounts": {}}
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(d, dict) and isinstance(d.get("accounts"), dict):
            return d
    except (OSError, ValueError):
        pass
    return {"version": 1, "accounts": {}}


def _save_index_locked(idx):
    _atomic_write_json(_index_path(), idx)


def _clean_label(label, fallback):
    s = re.sub(r"\s+", " ", str(label or "")).strip()[:48]
    return s or fallback


def _upsert_snapshot_locked(idx, auth_data, label=None, only_if_newer=False, touch_used=False):
    """写入或更新一个账号快照（必须在排他锁内调用）。"""
    info = parse_auth(auth_data)
    acc_id = info["id"]
    snap = _snapshot_path(acc_id)
    now = time.time()

    existing_snap = None
    if snap.exists():
        try:
            existing_snap = _read_json(snap)
        except Exception:  # noqa: BLE001
            existing_snap = None

    should_write = True
    if only_if_newer and existing_snap is not None:
        new_f = _auth_freshness(auth_data)
        old_f = _auth_freshness(existing_snap)
        if existing_snap == auth_data:
            should_write = False
        elif old_f > new_f:
            should_write = False

    if should_write:
        _atomic_write_json(snap, auth_data)

    prev = idx["accounts"].get(acc_id) or {}
    final_label = _clean_label(label, prev.get("label") or info["default_label"]) if label is not None else (
        prev.get("label") or info["default_label"]
    )
    meta = {
        "id": acc_id,
        "identity": info["identity"],
        "label": final_label,
        "email": info["email"] or prev.get("email") or "",
        "name": info["name"] or prev.get("name") or "",
        "plan": info["plan"] or prev.get("plan") or "",
        "auth_mode": info["auth_mode"] or prev.get("auth_mode") or "chatgpt",
        "account_id": info["account_id"] or prev.get("account_id") or "",
        "account_id_short": info["account_id_short"] or prev.get("account_id_short") or "",
        "user_id": info["user_id"] or prev.get("user_id") or "",
        "last_refresh": (info["last_refresh"] if should_write else prev.get("last_refresh")) or info["last_refresh"],
        "created_at": prev.get("created_at") or now,
        "updated_at": now if (should_write or label is not None or acc_id not in idx["accounts"]) else (prev.get("updated_at") or now),
        "last_used_at": now if touch_used else (prev.get("last_used_at") or (now if acc_id not in idx["accounts"] else 0)),
    }
    changed = prev != meta
    idx["accounts"][acc_id] = meta
    if changed:
        _save_index_locked(idx)
    return meta, should_write


def _sync_live_locked(idx, auto_save=False):
    """同步当前 live auth.json 到已有存档（如 auto_save=True 且未存档，则自动备份）。返回 live 元数据或 None。"""
    ap = _auth_path()
    if not ap.exists():
        return None
    live_data = _read_json(ap)
    if not live_data:
        return None
    info = parse_auth(live_data)
    acc_id = info["id"]
    if acc_id in idx["accounts"]:
        meta, _ = _upsert_snapshot_locked(idx, live_data, only_if_newer=True)
        return meta
    if auto_save:
        meta, _ = _upsert_snapshot_locked(idx, live_data, label=None, only_if_newer=False, touch_used=True)
        return meta
    return {
        "id": acc_id,
        "identity": info["identity"],
        "label": info["default_label"],
        "email": info["email"],
        "name": info["name"],
        "plan": info["plan"],
        "auth_mode": info["auth_mode"],
        "account_id": info["account_id"],
        "account_id_short": info["account_id_short"],
        "user_id": info["user_id"],
        "last_refresh": info["last_refresh"],
        "saved": False,
    }


def _public_account(meta, active_id=None, saved=True, quota_info=None):
    return {
        "id": meta["id"],
        "label": meta.get("label") or meta.get("email") or meta["id"],
        "email": meta.get("email") or "",
        "name": meta.get("name") or "",
        "plan": meta.get("plan") or "",
        "auth_mode": meta.get("auth_mode") or "chatgpt",
        "account_id_short": meta.get("account_id_short") or "",
        "last_refresh": meta.get("last_refresh") or "",
        "created_at": meta.get("created_at") or 0,
        "updated_at": meta.get("updated_at") or 0,
        "last_used_at": meta.get("last_used_at") or 0,
        "active": meta["id"] == active_id,
        "saved": saved,
        "quota": quota_info,
    }


# ---------------------------------------------------------------- 进程检测

def _proc_tree(pid):
    out, todo = [], [pid]
    seen = set()
    while todo and len(out) < 200:
        x = todo.pop()
        if x in seen:
            continue
        seen.add(x)
        out.append(x)
        for task in Path(f"/proc/{x}/task").glob("*/children"):
            try:
                todo += [int(c) for c in task.read_text().split()]
            except (OSError, ValueError):
                pass
    return out


def _open_rollouts(pid):
    ids = []
    try:
        fds = os.listdir(f"/proc/{pid}/fd")
    except OSError:
        return ids
    for fd in fds:
        try:
            m = _ROLLOUT_RE.search(os.readlink(f"/proc/{pid}/fd/{fd}"))
        except OSError:
            continue
        if m and m.group(1) not in ids:
            ids.append(m.group(1))
    return ids


def _proc_codex_home(pid):
    """读取进程的 CODEX_HOME；读不到 environ 返回 None（保守视为匹配），读得到但未设置时按默认 ~/.codex 处理。"""
    try:
        raw = Path(f"/proc/{pid}/environ").read_bytes()
    except OSError:
        return None
    home_val = None
    for item in raw.split(b"\x00"):
        if item.startswith(b"CODEX_HOME="):
            val = item[len(b"CODEX_HOME="):].decode("utf-8", "replace").strip()
            if val:
                try:
                    return Path(val).expanduser().resolve()
                except OSError:
                    return Path(val)
        elif item.startswith(b"HOME="):
            val = item[len(b"HOME="):].decode("utf-8", "replace").strip()
            if val:
                home_val = val
    base = Path(home_val) if home_val else Path.home()
    try:
        return (base / ".codex").resolve()
    except OSError:
        return base / ".codex"


def _is_codex_binary(comm, argv):
    c = (comm or "").strip()
    a0 = os.path.basename(argv[0]) if argv else ""
    if c in ("codex", "Codex", "ChatGPT") or a0 in ("codex", "Codex", "ChatGPT"):
        return True
    if a0 in ("node", "nodejs") and len(argv) >= 2 and os.path.basename(argv[1]) == "codex":
        return True
    return False


def _is_managed_daemon(argv, target_home):
    if "app-server" not in argv[1:]:
        return False
    if "--stdio" in argv[1:]:
        return False
    for a in argv[1:]:
        if a == "daemon" or "app-server-daemon" in a or "app-server-control" in a or a.startswith("unix://"):
            return True
    # 明确指定了 --listen stdio:// 的是外部 stdio 客户端（如 VS Code 或额度查询），不是受控 daemon
    for i, a in enumerate(argv[1:], 1):
        if a == "--listen" and i + 1 < len(argv) and argv[i + 1].startswith("stdio"):
            return False
        if a.startswith("--listen=stdio"):
            return False
    sock = target_home / "app-server-control" / "app-server-control.sock"
    return sock.exists() and len(argv) > 2


def _scan_system_codex_procs(target_home):
    """扫描本机指向 target_home 的 codex 相关进程。"""
    me = os.getpid()
    resolved_target = target_home.resolve()
    procs = []

    proc_root = Path("/proc")
    if proc_root.is_dir():
        for d in proc_root.iterdir():
            if not d.name.isdigit():
                continue
            pid = int(d.name)
            if pid == me:
                continue
            try:
                comm = (d / "comm").read_text(encoding="utf-8", errors="replace").strip()
                raw_cmd = (d / "cmdline").read_bytes()
            except OSError:
                continue
            if not raw_cmd:
                continue
            argv = [x.decode("utf-8", "replace") for x in raw_cmd.split(b"\x00") if x]
            if not _is_codex_binary(comm, argv):
                continue
            phome = _proc_codex_home(pid)
            if phome is not None and phome != resolved_target:
                continue
            procs.append({
                "pid": pid,
                "comm": comm,
                "argv": argv,
                "cmd": " ".join(argv)[:200],
                "is_daemon": _is_managed_daemon(argv, resolved_target),
                "open_rollouts": _open_rollouts(pid),
            })
        return procs

    # 非 Linux（如 macOS）兜底
    try:
        r = subprocess.run(["ps", "-axo", "pid=,comm=,args="], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return procs
    for line in r.stdout.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        if pid == me:
            continue
        comm = os.path.basename(parts[1])
        argv = parts[2].split()
        if not _is_codex_binary(comm, argv):
            continue
        procs.append({
            "pid": pid,
            "comm": comm,
            "argv": argv,
            "cmd": parts[2][:200],
            "is_daemon": _is_managed_daemon(argv, resolved_target),
            "open_rollouts": [],
        })
    return procs


def _active_login_pids():
    with _login_lock:
        job = _login_job
        pid = job.get("pid") if job and job.get("status") in ("starting", "waiting") else None
    if not pid:
        return set()
    return set(_proc_tree(pid)) if Path(f"/proc/{pid}").exists() else {pid}


def inspect_processes(terms=None, group_pids=None, ignore_pids=None, side_pids=None, side_busy=False):
    """把运行中的 Codex 进程分类为 notebook_terms / group_runs / side_runs / daemon / external。"""
    target_home = _codex_home()
    side_tree = set()
    for sp in (side_pids or ()):
        side_tree.update(_proc_tree(sp) if Path(f"/proc/{sp}").exists() else [sp])
    ignored = set(ignore_pids or ()) | _active_login_pids()
    if not side_busy:
        ignored |= side_tree

    if terms is None:
        try:
            terms = term.list_sessions()
        except Exception:  # noqa: BLE001
            terms = []

    pid_to_term = {}
    term_meta = {}
    for t in terms:
        if t.get("cli") != "codex" or not t.get("pid"):
            continue
        tname = t["name"]
        term_meta[tname] = {
            "name": tname,
            "sid": t.get("sid") or t.get("launch_sid") or "",
            "title": t.get("title") or tname,
            "cwd": t.get("cwd") or "",
            "pids": [],
        }
        tree = _proc_tree(t["pid"]) if Path(f"/proc/{t['pid']}").exists() else [t["pid"]]
        for p in tree:
            pid_to_term[p] = tname

    grp_tree = set()
    for gp in (group_pids or ()):
        grp_tree.update(_proc_tree(gp) if Path(f"/proc/{gp}").exists() else [gp])

    daemon, external, group_runs, side_runs = [], [], [], []
    for p in _scan_system_codex_procs(target_home):
        pid = p["pid"]
        if pid in ignored:
            continue
        if pid in pid_to_term:
            term_meta[pid_to_term[pid]]["pids"].append(pid)
            continue
        if pid in grp_tree:
            group_runs.append({"pid": pid, "cmd": p["cmd"]})
            continue
        if side_busy and pid in side_tree:
            side_runs.append({"pid": pid, "cmd": p["cmd"]})
            continue
        if p["is_daemon"] and not p["open_rollouts"]:
            daemon.append({"pid": pid, "cmd": p["cmd"]})
            continue
        entry = {"pid": pid, "cmd": p["cmd"]}
        if p["open_rollouts"]:
            entry["rollouts"] = len(p["open_rollouts"])
        external.append(entry)

    notebook_terms = [v for v in term_meta.values() if v["pids"]]
    return {
        "notebook_terms": notebook_terms,
        "group_runs": group_runs,
        "side_runs": side_runs,
        "daemon": daemon,
        "external": external,
    }


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _daemon_socket_exists():
    return (_codex_home() / "app-server-control" / "app-server-control.sock").exists()


def _restart_daemon():
    env = {**term.clean_env(os.environ), "CODEX_HOME": str(_codex_home())}
    try:
        r = subprocess.run(
            [_codex_bin(), "app-server", "daemon", "restart"],
            capture_output=True,
            text=True,
            timeout=DAEMON_RESTART_TIMEOUT,
            env=env,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, f"重启 codex app-server daemon 失败: {exc}"
    if r.returncode != 0:
        detail = (r.stderr or r.stdout or "").strip()[-200:]
        return False, f"重启 codex app-server daemon 返回错误: {detail or r.returncode}"
    return True, None


# ---------------------------------------------------------------- 公开操作 API

def status(terms=None, group_pids=None, quota_by_account=None, ignore_pids=None, sync_live=True, side_pids=None, side_busy=False):
    """返回完整账号状态、运行中进程和当前登录任务（不含任何敏感 token）。"""
    store = check_store()
    available = bool(shutil.which(_codex_bin()))
    qmap = quota_by_account or {}

    active_meta = None
    active_saved = False
    accounts_raw = {}
    live_error = None

    if sync_live:
        with _exclusive_lock():
            idx = _load_index_locked()
            try:
                active_meta = _sync_live_locked(idx, auto_save=False)
            except Exception as exc:  # noqa: BLE001
                live_error = str(exc)
            accounts_raw = dict(idx["accounts"])
    else:
        idx = _load_index_locked()
        accounts_raw = dict(idx["accounts"])
        try:
            active_meta = live_identity()
        except Exception as exc:  # noqa: BLE001
            live_error = str(exc)

    active_id = active_meta["id"] if active_meta else None
    active_saved = bool(active_id and active_id in accounts_raw)

    items = []
    for acc_id, meta in accounts_raw.items():
        if not _snapshot_path(acc_id).exists():
            continue
        items.append(_public_account(meta, active_id=active_id, saved=True, quota_info=qmap.get(acc_id)))
    items.sort(key=lambda x: (not x["active"], -(x["last_used_at"] or 0), x["label"].lower()))

    active_pub = None
    if active_meta:
        if active_saved:
            active_pub = _public_account(accounts_raw[active_id], active_id=active_id, saved=True, quota_info=qmap.get(active_id))
        else:
            active_pub = _public_account(active_meta, active_id=active_id, saved=False, quota_info=qmap.get(active_id))

    procs = inspect_processes(terms=terms, group_pids=group_pids, ignore_pids=ignore_pids, side_pids=side_pids, side_busy=side_busy)
    return {
        "available": available,
        "codex_home": str(_codex_home()),
        "store_mode": store["mode"],
        "store_ok": store["ok"],
        "store_error": store["error"],
        "live_error": live_error,
        "active": active_pub,
        "active_saved": active_saved,
        "accounts": items,
        "processes": procs,
        "login": login_status(),
    }


def save_current(label=None):
    """把当前 live auth.json 保存（或更新）到账号库。"""
    store = check_store()
    if not store["ok"]:
        raise ValueError(store["error"])
    with _exclusive_lock():
        ap = _auth_path()
        if not ap.exists():
            raise ValueError(f"当前还没有 Codex 登录文件（{ap} 不存在），请先登录账号")
        live_data = _read_json(ap)
        idx = _load_index_locked()
        meta, _ = _upsert_snapshot_locked(idx, live_data, label=label, only_if_newer=False, touch_used=True)
    _notify()
    return _public_account(meta, active_id=meta["id"], saved=True)


def rename_account(acc_id, label):
    new_label = re.sub(r"\s+", " ", str(label or "")).strip()[:48]
    if not new_label:
        raise ValueError("备注名不能为空")
    with _exclusive_lock():
        idx = _load_index_locked()
        meta = idx["accounts"].get(acc_id)
        if not meta:
            raise ValueError("找不到这个已保存的账号")
        meta["label"] = new_label
        meta["updated_at"] = time.time()
        _save_index_locked(idx)
    _notify()
    cur = live_identity()
    return _public_account(meta, active_id=cur["id"] if cur else None, saved=True)


def delete_account(acc_id):
    """仅删除 MeowNotebook 中的账号存档，不会改动或登出当前 ~/.codex/auth.json。"""
    with _exclusive_lock():
        idx = _load_index_locked()
        if acc_id not in idx["accounts"]:
            raise ValueError("找不到这个已保存的账号")
        removed = idx["accounts"].pop(acc_id)
        _save_index_locked(idx)
        _snapshot_path(acc_id).unlink(missing_ok=True)
    _notify()
    return {"ok": True, "deleted": removed["id"], "label": removed.get("label") or removed["id"]}


def resolve_account(query):
    """给 CLI 使用：按 ID / ID 前缀 / 备注名 / 邮箱查找已保存账号。"""
    q = str(query or "").strip()
    if not q:
        raise ValueError("请指定要操作的账号（ID、备注名或邮箱）")
    idx = _load_index_locked()
    accs = [m for k, m in idx["accounts"].items() if _snapshot_path(k).exists()]
    if q in idx["accounts"] and _snapshot_path(q).exists():
        return idx["accounts"][q]
    ql = q.lower()
    exact_label = [m for m in accs if (m.get("label") or "").lower() == ql]
    if len(exact_label) == 1:
        return exact_label[0]
    exact_email = [m for m in accs if (m.get("email") or "").lower() == ql]
    if len(exact_email) == 1:
        return exact_email[0]
    if len(exact_email) > 1:
        choices = "、".join(f"{m['label']} ({m['id']})" for m in exact_email)
        raise ValueError(f"有多个账号使用邮箱 {q}，请改用账号 ID 或备注名：{choices}")
    prefix = [m for m in accs if m["id"].startswith(ql)]
    if len(prefix) == 1:
        return prefix[0]
    if len(prefix) > 1:
        raise ValueError(f"ID 前缀 {q} 匹配到多个账号，请多写几位")
    raise ValueError(f"找不到账号 {q!r}（运行 `python3 ccnb.py codex status` 查看可用账号）")


def _format_block_message(procs):
    parts = []
    if procs["external"]:
        pids = ", ".join(str(p["pid"]) for p in procs["external"][:5])
        parts.append(f"外部终端/应用中有 {len(procs['external'])} 个 Codex 进程正在运行（PID: {pids}），请先手动关闭")
    if procs["group_runs"]:
        parts.append(f"群聊中正在执行 {len(procs['group_runs'])} 个 Codex 任务，请等本轮发言结束")
    if procs.get("side_runs"):
        parts.append("侧栏讨论正在回答中，请等待完成或点击停止后再切号")
    if procs["notebook_terms"]:
        names = "、".join(t["title"] for t in procs["notebook_terms"][:4])
        extra = f" 等 {len(procs['notebook_terms'])} 个" if len(procs["notebook_terms"]) > 4 else ""
        parts.append(f"MeowNotebook 中有 {len(procs['notebook_terms'])} 个 Codex 终端正在运行（{names}{extra}）")
    return "；".join(parts) or "检测到正在运行的 Codex 进程"


def switch_account(
    target_id,
    stop_notebook_terms=False,
    restart_daemon=True,
    terms=None,
    group_pids=None,
    ignore_pids=None,
    quota_lock=None,
    side_pids=None,
    side_busy=False,
):
    """安全切换到目标已保存账号。"""
    store = check_store()
    if not store["ok"]:
        raise ValueError(store["error"])

    ap = _auth_path()
    if ap.is_symlink():
        raise RuntimeError(f"拒绝切换：{ap} 是符号链接")

    snap_path = _snapshot_path(target_id)
    if not snap_path.exists():
        raise ValueError("找不到目标账号快照")

    stopped_terms = []
    daemon_restarted = False
    daemon_warning = None
    auto_backed_up = None

    qctx = quota_lock if quota_lock is not None else contextlib.nullcontext()
    with _exclusive_lock():
        with qctx:
            idx = _load_index_locked()
            target_meta = idx["accounts"].get(target_id)
            if not target_meta:
                raise ValueError("找不到目标账号")
            target_data = _read_json(snap_path)
            parse_auth(target_data)

            # 1. 先同步当前 live token（未存档的自动备份，绝不丢 token）
            live_before = None
            if ap.exists():
                live_data = _read_json(ap)
                live_info = parse_auth(live_data)
                was_saved = live_info["id"] in idx["accounts"]
                live_before = _sync_live_locked(idx, auto_save=True)
                if not was_saved and live_before:
                    auto_backed_up = live_before["label"]
                if live_info["id"] == target_id:
                    target_meta = idx["accounts"][target_id]
                    target_meta["last_used_at"] = time.time()
                    _save_index_locked(idx)
                    return {
                        "ok": True,
                        "switched": False,
                        "already_active": True,
                        "account": _public_account(target_meta, active_id=target_id, saved=True),
                        "stopped_terms": [],
                        "daemon_restarted": False,
                        "daemon_warning": None,
                        "auto_backed_up": auto_backed_up,
                    }

            # 2. 检查运行中的 Codex 进程
            procs = inspect_processes(terms=terms, group_pids=group_pids, ignore_pids=ignore_pids, side_pids=side_pids, side_busy=side_busy)
            if procs["external"] or procs["group_runs"] or procs.get("side_runs"):
                raise SwitchBlockedError(_format_block_message(procs), procs, can_stop_notebook=False)

            if procs["notebook_terms"]:
                if not stop_notebook_terms:
                    raise SwitchBlockedError(_format_block_message(procs), procs, can_stop_notebook=True)
                watch_pids = []
                for t in procs["notebook_terms"]:
                    term.kill_session(t["name"])
                    stopped_terms.append({"name": t["name"], "title": t["title"], "sid": t["sid"]})
                    watch_pids.extend(t["pids"])
                deadline = time.monotonic() + STOP_TIMEOUT
                while time.monotonic() < deadline and any(_pid_alive(p) for p in watch_pids):
                    time.sleep(0.15)
                # 停掉后再次全量扫描（不传旧的 terms 快照）
                procs_after = inspect_processes(terms=None, group_pids=group_pids, ignore_pids=ignore_pids, side_pids=side_pids, side_busy=side_busy)
                if procs_after["external"] or procs_after["group_runs"] or procs_after.get("side_runs") or procs_after["notebook_terms"]:
                    raise SwitchBlockedError(
                        "结束 MeowNotebook 内的 Codex 终端后仍有 Codex 进程未退出：" + _format_block_message(procs_after),
                        procs_after,
                        can_stop_notebook=bool(procs_after["notebook_terms"] and not procs_after["external"] and not procs_after["group_runs"] and not procs_after.get("side_runs")),
                    )
                procs = procs_after
                # 终端退出前如果刚刷新过 token，最后再同步一次
                if ap.exists():
                    _sync_live_locked(idx, auto_save=True)

            # 3. 重新读取目标快照并原子替换 live auth.json
            target_data = _read_json(snap_path)
            _atomic_write_json(ap, target_data)
            target_meta = idx["accounts"][target_id]
            target_meta["last_used_at"] = time.time()
            _save_index_locked(idx)

            # 4. 如有运行中的受控 codex app-server daemon，自动重启使其加载新凭据
            if restart_daemon and (procs["daemon"] or _daemon_socket_exists()):
                daemon_restarted, daemon_warning = _restart_daemon()

    _notify()
    return {
        "ok": True,
        "switched": True,
        "already_active": False,
        "account": _public_account(target_meta, active_id=target_id, saved=True),
        "stopped_terms": stopped_terms,
        "daemon_restarted": daemon_restarted,
        "daemon_warning": daemon_warning,
        "auto_backed_up": auto_backed_up,
    }


# ---------------------------------------------------------------- 隔离临时目录 device-auth 登录

def cleanup_stale_logins():
    """清理上次异常退出遗留的 .login-* 临时目录。"""
    if not STORE_DIR.is_dir():
        return
    with _login_lock:
        active_id = _login_job["id"] if _login_job and _login_job.get("status") in ("starting", "waiting") else None
    for p in STORE_DIR.glob(".login-*"):
        if active_id and p.name == f".login-{active_id}":
            continue
        shutil.rmtree(p, ignore_errors=True)


def _strip_ansi(text):
    return _ANSI_RE.sub("", text or "")


def _parse_device_auth(text):
    clean = _strip_ansi(text)
    url = None
    code = None
    m_url = _URL_RE.search(clean)
    if m_url:
        url = m_url.group(0).rstrip(".,);]")
    lines = [ln.strip() for ln in clean.splitlines()]
    for i, ln in enumerate(lines):
        if "one-time code" in ln.lower() or "enter this" in ln.lower():
            for cand in lines[i:i + 4]:
                if "http://" in cand or "https://" in cand:
                    continue
                mc = _CODE_RE.search(cand)
                if mc:
                    code = mc.group(1)
                    break
            if code:
                break
    if not code:
        for ln in lines:
            if "http://" in ln or "https://" in ln:
                continue
            mc = _CODE_RE.fullmatch(ln)
            if mc:
                code = mc.group(1)
                break
    return url, code


def _public_login(job):
    if not job:
        return None
    return {
        "id": job["id"],
        "status": job["status"],
        "label": job.get("label") or "",
        "url": job.get("url") or "",
        "code": job.get("code") or "",
        "error": job.get("error"),
        "account": job.get("account"),
        "started_at": job.get("started_at") or 0,
        "finished_at": job.get("finished_at") or 0,
    }


def login_status():
    with _login_lock:
        return _public_login(_login_job)


def _kill_proc(p):
    if not p:
        return
    try:
        os.killpg(p.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError, OSError):
        pass
    try:
        p.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
        try:
            p.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass


def cancel_login():
    global _login_job
    with _login_lock:
        job = _login_job
        if not job:
            return None
        if job["status"] not in ("starting", "waiting"):
            _login_job = None
            _notify()
            return None
        job["cancel_requested"] = True
        proc = job.get("_proc")
    _kill_proc(proc)
    with _login_lock:
        if _login_job and _login_job["id"] == job["id"]:
            _login_job = None
    _notify()
    return None


def start_login(label=None, restart=False):
    """在独立临时 CODEX_HOME 中启动 `codex login --device-auth`，不触碰当前 live 登录。"""
    global _login_job
    if not shutil.which(_codex_bin()):
        raise ValueError(f"没找到 {_codex_bin()} 命令，请先安装 Codex CLI")
    store = check_store()
    if not store["ok"]:
        raise ValueError(store["error"])

    clean_lbl = re.sub(r"\s+", " ", str(label or "")).strip()[:48] or None
    with _login_lock:
        if _login_job and _login_job["status"] in ("starting", "waiting"):
            if not restart:
                return _public_login(_login_job)
    if restart:
        cancel_login()

    _ensure_store()
    job_id = uuid.uuid4().hex[:12]
    tmp_home = STORE_DIR / f".login-{job_id}"
    tmp_home.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(tmp_home, 0o700)
    except OSError:
        pass
    cfg_fd = os.open(str(tmp_home / "config.toml"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(cfg_fd, b'cli_auth_credentials_store = "file"\n')
    finally:
        os.close(cfg_fd)

    env = {**term.clean_env(os.environ), "CODEX_HOME": str(tmp_home), "NO_COLOR": "1"}
    try:
        proc = subprocess.Popen(
            [_codex_bin(), "login", "--device-auth"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=env,
            start_new_session=True,
        )
    except OSError as exc:
        shutil.rmtree(tmp_home, ignore_errors=True)
        raise RuntimeError(f"启动 codex login 失败: {exc}") from None

    job = {
        "id": job_id,
        "status": "starting",
        "label": clean_lbl or "",
        "url": "",
        "code": "",
        "error": None,
        "account": None,
        "started_at": time.time(),
        "finished_at": 0,
        "pid": proc.pid,
        "cancel_requested": False,
        "_proc": proc,
    }
    with _login_lock:
        _login_job = job

    def worker():
        global _login_job
        buf = ""
        fd = proc.stdout.fileno()
        deadline = time.monotonic() + LOGIN_TIMEOUT
        timed_out = False
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    timed_out = True
                    _kill_proc(proc)
                    break
                rlist, _, _ = select.select([fd], [], [], min(0.5, remaining))
                if rlist:
                    chunk = os.read(fd, 4096)
                    if not chunk:
                        break
                    buf += chunk.decode("utf-8", "replace")
                    url, code = _parse_device_auth(buf)
                    changed = False
                    with _login_lock:
                        if url and job["url"] != url:
                            job["url"] = url
                            changed = True
                        if code and job["code"] != code:
                            job["code"] = code
                            changed = True
                        if job["status"] == "starting" and job["url"] and job["code"]:
                            job["status"] = "waiting"
                            changed = True
                    if changed:
                        _notify()
                elif proc.poll() is not None:
                    # 读完管道里残余输出
                    while True:
                        r2, _, _ = select.select([fd], [], [], 0.05)
                        if not r2:
                            break
                        chunk = os.read(fd, 4096)
                        if not chunk:
                            break
                        buf += chunk.decode("utf-8", "replace")
                    break
            rc = proc.wait(timeout=5)
            with _login_lock:
                cancelled = job["cancel_requested"]
            if cancelled:
                with _login_lock:
                    if _login_job and _login_job["id"] == job["id"]:
                        _login_job = None
            elif timed_out:
                with _login_lock:
                    job["status"] = "error"
                    job["error"] = "登录超时（15 分钟未完成授权），请重新开始"
                    job["finished_at"] = time.time()
            elif rc != 0:
                clean_lines = [ln.strip() for ln in _strip_ansi(buf).splitlines() if ln.strip()]
                detail = clean_lines[-1][:200] if clean_lines else f"退出码 {rc}"
                with _login_lock:
                    job["status"] = "error"
                    job["error"] = f"Codex 登录未完成: {detail}"
                    job["finished_at"] = time.time()
            else:
                auth_file = tmp_home / "auth.json"
                if not auth_file.exists():
                    raise RuntimeError("登录命令已退出，但未生成 auth.json")
                new_auth = _read_json(auth_file)
                with _exclusive_lock():
                    idx = _load_index_locked()
                    meta, _ = _upsert_snapshot_locked(idx, new_auth, label=clean_lbl, only_if_newer=False)
                cur = live_identity()
                acc_pub = _public_account(meta, active_id=cur["id"] if cur else None, saved=True)
                with _login_lock:
                    job["status"] = "done"
                    job["account"] = acc_pub
                    job["error"] = None
                    job["finished_at"] = time.time()
        except Exception as exc:  # noqa: BLE001
            with _login_lock:
                if job["cancel_requested"]:
                    if _login_job and _login_job["id"] == job["id"]:
                        _login_job = None
                else:
                    job["status"] = "error"
                    job["error"] = str(exc)[:200] or type(exc).__name__
                    job["finished_at"] = time.time()
        finally:
            try:
                proc.stdout.close()
            except OSError:
                pass
            _kill_proc(proc)
            shutil.rmtree(tmp_home, ignore_errors=True)
            with _login_lock:
                job["_proc"] = None
                job["pid"] = None
            _notify()

    threading.Thread(target=worker, daemon=True).start()
    _notify()
    return _public_login(job)
