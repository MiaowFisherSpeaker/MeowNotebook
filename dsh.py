"""DeepSeek Harness Web RPC and read-only access to its local session logs."""
import base64
import binascii
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

BIN = os.environ.get("DSH_BIN", "dsh")
HOME = Path(os.environ.get("DSH_HOME") or Path.home() / ".dsh").expanduser().resolve()
PORT = int(os.environ.get("CCNB_DSH_PORT", "3080"))
TOKEN_FILE = Path(os.environ.get("CCNB_DSH_TOKEN_FILE") or HOME / "meownotebook-web-token").expanduser()
LINKS = Path(__file__).resolve().parent / "data" / "dsh"
ID = re.compile(r"[\w-]{1,100}\Z")
LOG = re.compile(r"session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?\Z")
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/gif"}
_link_lock = threading.Lock()
_link_time = float("-inf")
_auth_lock = threading.Lock()
_auth = None
_catalog_lock = threading.Lock()
_catalog = (0.0, None)
_sessions_lock = threading.Lock()
_sessions = (0.0, {})


def _request(method, path, headers=None, body=None):
    conn = HTTPConnection("127.0.0.1", PORT, timeout=8)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        with conn.getresponse() as res:
            return res.status, res.getheader("Set-Cookie"), res.read()
    except OSError as exc:
        raise RuntimeError("连不上本机 DeepSeek Harness Web 服务") from exc
    finally:
        conn.close()


def token():
    try:
        value = TOKEN_FILE.read_text(encoding="ascii").strip()
    except OSError as exc:
        raise RuntimeError("DeepSeek Harness Web 服务尚未提供登录令牌") from exc
    if not re.fullmatch(r"[A-Za-z0-9_-]{16,256}", value):
        raise RuntimeError("DeepSeek Harness Web 登录令牌无效")
    return value


def web_url():
    return f"http://localhost:{PORT}/?token={quote(token())}"


def _cookie(failed=None):
    global _auth
    with _auth_lock:
        secret = token()
        if _auth and _auth[0] == secret and _auth[1] != failed:
            return _auth[1]
        status, cookie, _ = _request("GET", "/?token=" + quote(secret))
        if status != 303 or not cookie:
            raise RuntimeError("DeepSeek Harness Web 登录失败")
        cookie = cookie.split(";", 1)[0]
        _auth = secret, cookie
        return cookie


def rpc(endpoint, request=None):
    rpc_id = str(uuid.uuid4())
    arg = "_request" if endpoint == "session/list" else "request"
    body = json.dumps({"type": "client-request", "rpcId": rpc_id, "method": endpoint,
                       "payload": {"args": {} if request is None else {arg: request}}}, ensure_ascii=False).encode()
    cookie = _cookie()
    for _ in range(2):
        status, _, raw = _request("POST", "/api/" + endpoint, {
            "Content-Type": "application/json", "Cookie": cookie, "Origin": f"http://127.0.0.1:{PORT}",
        }, body)
        if status != 401:
            break
        cookie = _cookie(failed=cookie)
    if status != 200:
        raise RuntimeError(f"DeepSeek Harness {endpoint} 返回 HTTP {status}")
    envelope = json.loads(raw)
    if envelope.get("rpcId") != rpc_id or envelope.get("type") != "server-response":
        raise RuntimeError("DeepSeek Harness 返回了无效的响应")
    result = envelope["result"]
    if not result["ok"]:
        error = result.get("error") or {}
        raise ValueError(error.get("message") or error.get("code") or "DeepSeek Harness 调用失败")
    return result.get("value")


def sessions(force=False):
    global _sessions
    if not TOKEN_FILE.is_file():
        return {}
    with _sessions_lock:
        now = time.monotonic()
        if force or now - _sessions[0] >= 1:
            try:
                rows = {row["sessionId"]: row for row in rpc("session/list", {})["items"]
                        if ID.fullmatch(row["sessionId"])}
            except (RuntimeError, ValueError):
                rows = {}
            _sessions = now, rows
        return _sessions[1]


def state(sid):
    return rpc("session/state", {"sessionId": sid})


def create(cwd):
    path = str(Path(cwd).expanduser().resolve())
    workspace = rpc("workspace/create", {"path": path})["workspace"]
    sid = rpc("session/create", {"workspaceId": workspace["workspaceId"],
                                 "sessionId": "session-" + str(uuid.uuid4())})["sessionId"]
    sessions(force=True)
    return sid


def prompt(sid, message, request_id, mode="queue", images=()):
    if not isinstance(images, (list, tuple)) or len(images) > 4:
        raise ValueError("每条消息最多附 4 张图片")
    content = [{"type": "text", "text": message}] if message else []
    total = 0
    for image in images:
        if not isinstance(image, dict) or image.get("mediaType") not in IMAGE_TYPES or not isinstance(image.get("data"), str):
            raise ValueError("DSH 图片支持 PNG、JPEG、WebP 和 GIF")
        try:
            raw = base64.b64decode(image["data"], validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ValueError("图片数据无效") from exc
        total += len(raw)
        if not raw or total > 6 * 1024 * 1024:
            raise ValueError("每条消息的图片合计上限为 6 MB")
        content.append({"type": "image", "mediaType": image["mediaType"], "data": image["data"],
                        "name": str(image.get("name") or "图片")[:120]})
    if not content:
        raise ValueError("请输入消息或添加图片")
    return rpc("session/prompt", {"sessionId": sid, "requestId": request_id or str(uuid.uuid4()),
                                  "mode": mode, "content": content})


def queue_items(snapshot):
    return [{"id": row["id"], "text": part_text(row["content"]) or "(附件)", "ts": None,
             "attachments": any(p.get("type") in ("image", "file") for p in row["content"] if isinstance(p, dict)),
             "steering": row["placement"] == "steering"}
            for row in snapshot.get("queue") or [] if row["placement"] in ("queued", "steering")]


def update_queue(sid, item_id, action):
    item = next((item for item in queue_items(state(sid)) if item["id"] == item_id), None)
    if item:
        rpc("session/updateQueue", {"sessionId": sid, "itemId": item_id, "action": {"kind": action}})
    return {"item": item, "steered": bool(item) and action == "steer", "queue": queue_items(state(sid))}


def turn_result(sid, request_id, after_seq):
    """Find the finished turn that consumed one exact client submission."""
    query = {"address": {"kind": "session", "sessionId": sid}, "maxMessages": 100}
    pages = []
    while True:
        page = rpc("session/events", query)
        events = [row["event"] for row in page["records"] if row.get("type") == "event"]
        if not events:
            break
        pages.append(events)
        first = events[0]["seq"]
        if first <= after_seq or not page["hasMore"]:
            break
        query.update(throughSeq=page["cursor"], beforeSeq=first)
    matched, answer = False, ""
    for page in reversed(pages):
        for event in page:
            if event["seq"] <= after_seq:
                continue
            kind, data = event["type"], event["data"]
            if kind == "user/message" and (data.get("source") or {}).get("rpcId") == request_id:
                matched = True
            elif matched and kind == "assistant/message":
                answer = part_text((data.get("message") or {}).get("content") or []) or answer
            elif matched and kind == "turn/end":
                return data.get("reason") or {}, answer
    return None, ""


def model_catalog():
    global _catalog
    with _catalog_lock:
        now = time.monotonic()
        if _catalog[1] is None or now - _catalog[0] >= 15:
            current = rpc("session/modelCatalog")
            _catalog = now, current
        return _catalog[1]


def model_id(selected):
    return f"{selected['provider']}/{selected['model']}" if selected.get("provider") and selected.get("model") else None


def models(catalog=None):
    return [{"id": model_id({"provider": group["id"], "model": model["id"]}),
             "label": model["name"], "efforts": [e["id"] for e in (model.get("reasoning") or {}).get("efforts", [])],
             "default_effort": (model.get("reasoning") or {}).get("defaultEffort")}
            for group in (catalog or model_catalog())["groups"] for model in group["models"]]


def selection(sid, model=None, effort=None):
    catalog = model_catalog()
    projections = rpc("session/projections", {"sessionId": sid})
    selected = (((projections or {}).get("values") or {}).get("modelSelection") or {}).get("next") or catalog["default"]
    if model is None and effort is None:
        return selected
    current = model_id(selected)
    target = next((row for row in models(catalog) if row["id"] == (model or current)), None)
    if target is None:
        raise ValueError("请先在 DeepSeek Harness 中配置可用的模型")
    if effort and effort not in target["efforts"]:
        raise ValueError(f"{target['label']} 没有 {effort} 这一档")
    provider, _, name = target["id"].partition("/")
    choice = {"sessionId": sid, "provider": provider, "model": name}
    level = effort or (selected.get("reasoningEffort") if target["id"] == current else None)
    if level in target["efforts"]:
        choice["reasoningEffort"] = level
    return rpc("session/selectModel", choice)["selected"]


def part_text(parts, kind="text"):
    return "".join(p.get("text", p.get("thinking", "")) for p in parts
                   if isinstance(p, dict) and p.get("type") == kind).strip()


def iso(ms):
    if isinstance(ms, (int, float)):
        return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat(timespec="milliseconds")
    return ms if isinstance(ms, str) else None


def session_files(force=False):
    """Expose the newest canonical generation via the Notebook's ID-based paths."""
    global _link_time
    with _link_lock:
        now = time.monotonic()
        if not force and now - _link_time < 1:
            return list(LINKS.glob("*.jsonl"))
        wanted = {}
        for folder in (HOME / "sessions").glob("*/*"):
            sid = unquote(folder.name)
            if not ID.fullmatch(sid):
                continue
            for path in folder.glob("session*.jsonl*"):
                match = LOG.fullmatch(path.name)
                if not match or not path.is_file():
                    continue
                generation = int(match[1] or 0)
                if sid not in wanted or generation > wanted[sid][0]:
                    wanted[sid] = generation, path
        if wanted:
            LINKS.mkdir(mode=0o700, parents=True, exist_ok=True)
        for link in LINKS.glob("*.jsonl"):
            target = wanted.get(link.stem)
            try:
                if link.is_symlink() and (not target or Path(os.readlink(link)) != target[1]):
                    link.unlink(missing_ok=True)
            except FileNotFoundError:
                pass
        for sid, (_, path) in wanted.items():
            try:
                (LINKS / (sid + ".jsonl")).symlink_to(path)
            except FileExistsError:
                pass
        _link_time = now
        return list(LINKS.glob("*.jsonl"))


@contextmanager
def headless_command(model=None, effort=None, access="chat", web=False):
    """Isolated one-shot run using the local DSH provider configuration."""
    default = {"provider": "deepseek-official", "model": "deepseek-flash"}
    try:
        default = model_catalog()["default"]
    except (RuntimeError, ValueError):
        pass
    if model:
        provider, _, name = model.partition("/")
        if not provider or not name:
            raise ValueError("DSH 模型需要指定 provider/model")
        selected = {"provider": provider, "model": name}
    else:
        selected = dict(default)
    if effort:
        selected["reasoningEffort"] = effort
    allowed = ["web_search", "web_fetch"] if web else []
    if access in ("read", "auto"):
        allowed.extend(["read", "glob", "grep", "read_image"])
    if access == "auto":
        allowed.extend(["write", "edit", "bash"])
    with tempfile.TemporaryDirectory(prefix="ccnb-dsh-") as tmp:
        overlay = Path(tmp) / "overlay.yml"
        rows = [
            {"id": "session-persistence-jsonl", "config": {"root": str(Path(tmp) / "sessions")}},
            {"id": "session-title-llm", "disabled": True},
            {"id": "agent-instructions", "disabled": access == "chat"},
            {"id": "agent-default-model", "config": selected},
            {"id": "credentials", "disabled": False},
            {"id": "authorization", "disabled": False},
            {"id": "deepseek-account", "disabled": False},
            {"insert": [{"id": "meownotebook-tools", "name": str(Path(__file__).with_name("dsh-tools.mjs")),
                         "config": {"allowed": allowed}}]},
        ]
        overlay.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
        permission = "workspace-write" if access == "auto" else "read-only"
        yield [BIN, "--profile", "headless", "--patch", str(overlay), "--json",
               "--permission-mode", permission, "--approval-policy", "never", "-"]


def run_events(out):
    for line in out.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            yield event


def final_text(events, code, error):
    final = next((event for event in reversed(events) if event.get("type") == "final"), {})
    text = str(final.get("text") or "").strip()
    if not code and (final.get("reason") or {}).get("kind") == "completed" and text:
        return text
    detail = (final.get("reason") or {}).get("error") or {}
    message = detail.get("message") or next((e.get("message") for e in reversed(events) if e.get("type") == "error"), None)
    raise RuntimeError((message or error.strip() or "DSH 没有返回回答")[-600:])


def generate(text, timeout, model=None, effort=None):
    with headless_command(model, effort) as command, tempfile.TemporaryDirectory(prefix="ccnb-dsh-work-") as cwd:
        proc = subprocess.run(command, input=text, capture_output=True, timeout=timeout, cwd=cwd,
                              encoding="utf-8", errors="replace")
    return final_text(list(run_events(proc.stdout)), proc.returncode, proc.stderr)


def serve_web():
    """Run the local Web UI and exchange its printed URL for a private token file."""
    TOKEN_FILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    TOKEN_FILE.unlink(missing_ok=True)
    with subprocess.Popen([BIN, "web", "--host", "127.0.0.1", "--port", str(PORT), "--no-open"],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace") as proc:
        def stop(_signum, _frame):
            if proc.poll() is None:
                proc.terminate()

        signal.signal(signal.SIGTERM, stop)
        try:
            for line in proc.stdout:
                if line.startswith("dsh web: http://"):
                    url = urlsplit(line.partition("dsh web: ")[2].strip())
                    secret = parse_qs(url.query).get("token", [""])[0]
                    if url.hostname != "127.0.0.1" or url.port != PORT or not re.fullmatch(r"[A-Za-z0-9_-]{16,256}", secret):
                        raise RuntimeError("DSH did not announce an authenticated loopback URL")
                    fd, temp = tempfile.mkstemp(dir=TOKEN_FILE.parent, prefix=".dsh-web-")
                    with os.fdopen(fd, "w", encoding="ascii") as stream:
                        stream.write(secret + "\n")
                    os.replace(temp, TOKEN_FILE)
                    print(f"dsh web: ready on http://127.0.0.1:{PORT}/", flush=True)
                else:
                    print(line, end="", flush=True)
        finally:
            TOKEN_FILE.unlink(missing_ok=True)
            if proc.poll() is None:
                proc.terminate()
        return proc.wait()


if __name__ == "__main__":
    if sys.argv[1:] != ["serve"]:
        sys.exit("Usage: python3 dsh.py serve")
    sys.exit(serve_web())
