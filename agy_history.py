"""Read Antigravity CLI's local conversation databases without modifying them."""

import hashlib
import json
import os
import re
import sqlite3
import threading
from collections import defaultdict
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit


HOME = Path.home() / ".gemini" / "antigravity-cli"
ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
_summary_lock = threading.Lock()
_summary_key, _summaries = None, {}


def _connect(path):
    return closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.25))


def _stat_key(path):
    try:
        st = path.stat()
        return st.st_ino, st.st_mtime_ns, st.st_size
    except OSError:
        return None


def _wal_key(path):
    return _stat_key(path.with_name(path.name + "-wal"))


def _workspace(uri):
    parsed = urlsplit(uri)
    if parsed.scheme == "file" and parsed.netloc.lower() in ("", "localhost") and parsed.path.startswith("/"):
        return unquote(parsed.path)
    return None


def _summary_rows():
    global _summary_key, _summaries
    db = HOME / "conversation_summaries.db"
    key = (db, _stat_key(db), _wal_key(db))
    with _summary_lock:
        if key == _summary_key:
            return _summaries
        if not key[1]:
            _summary_key, _summaries = key, {}
            return _summaries
        rows = {}
        try:
            with _connect(db) as conn:
                for sid, title, uris, updated in conn.execute(
                    "SELECT conversation_id, title, workspace_uris, last_modified_time FROM conversation_summaries"
                ):
                    try:
                        cwd = next(filter(None, map(_workspace, json.loads(uris))), None)
                    except (TypeError, ValueError):
                        cwd = None
                    try:
                        updated = datetime.fromisoformat(updated).isoformat()
                    except (TypeError, ValueError):
                        updated = None
                    rows[sid] = title.strip(), cwd, updated
        except sqlite3.Error:
            return _summaries if _summary_key and _summary_key[0] == db else {}
        _summary_key, _summaries = key, rows
        return rows


def summary(path):
    return _summary_rows().get(path.stem, ("", None, None))


def file_key(path, st):
    wal = _wal_key(path)
    mtime_ns = max(st.st_mtime_ns, wal[1]) if wal and wal[2] > 32 else st.st_mtime_ns
    data = st.st_ino, st.st_mtime_ns, st.st_size, wal, summary(path)
    return mtime_ns, hashlib.blake2b(repr(data).encode(), digest_size=12).hexdigest()


def conversation_path(sid):
    return HOME / "conversations" / f"{sid}.db"


def files():
    return (p for p in (HOME / "conversations").glob("*.db") if ID.fullmatch(p.stem))


def active_sessions():
    """Conversation ID → PID holding its Antigravity presence lock (Linux)."""
    try:
        locks = Path("/proc/locks").read_text().splitlines()
    except OSError:
        return {}
    owners = {}
    for lock in locks:
        cols = lock.split()
        if len(cols) >= 8 and cols[1] == "FLOCK" and cols[3] == "WRITE":
            major, minor, ino = cols[5].split(":")
            owners[(int(major, 16), int(minor, 16), int(ino))] = int(cols[4])
    out = {}
    for p in (HOME / "presence").glob("*.lock"):
        if not ID.fullmatch(p.stem):
            continue
        try:
            st = p.stat()
        except OSError:
            continue
        pid = owners.get((os.major(st.st_dev), os.minor(st.st_dev), st.st_ino))
        if pid and pid > 0:
            out[p.stem] = pid
    return out


def _varint(data, pos):
    value = 0
    for shift in range(0, 70, 7):
        if pos >= len(data):
            break
        byte = data[pos]
        pos += 1
        value |= (byte & 0x7f) << shift
        if byte < 0x80:
            return value, pos
    raise ValueError("invalid protobuf varint")


def _fields(data):
    """The wire types used by agy's format-0 trajectory steps."""
    fields = defaultdict(list)
    pos = 0
    while pos < len(data):
        tag, pos = _varint(data, pos)
        number, wire = divmod(tag, 8)
        if not number:
            raise ValueError("invalid protobuf field")
        if wire == 0:
            value, pos = _varint(data, pos)
        elif wire in (1, 2, 5):
            if wire == 2:
                size, pos = _varint(data, pos)
            else:
                size = 8 if wire == 1 else 4
            end = pos + size
            if end > len(data):
                raise ValueError("truncated protobuf field")
            value, pos = data[pos:end], end
        else:
            raise ValueError("unknown protobuf wire type")
        fields[number].append(value)
    return fields


def _field(fields, number, default=b""):
    return fields[number][-1] if fields[number] else default


def _text(fields, number):
    return _field(fields, number).decode("utf-8").strip()


def _timestamp(metadata):
    stamp = _fields(_field(_fields(metadata), 1))
    if not stamp[1]:
        return None
    return datetime.fromtimestamp(_field(stamp, 1), timezone.utc).replace(
        microsecond=_field(stamp, 2, 0) // 1000
    ).isoformat()


def steps(path):
    """Yield (question?, text, timestamp, tool count, cwd) from saved user/model steps."""
    with _connect(path) as conn:
        for kind, metadata, payload in conn.execute(
            """SELECT step_type, metadata, step_payload FROM steps
               WHERE step_type IN (14, 15) AND step_format = 0 ORDER BY idx"""
        ):
            try:
                fields = _fields(payload or b"")
                ts = _timestamp(metadata or _field(fields, 5))
                if kind == 14:  # USER_INPUT
                    user = _fields(_field(fields, 19))
                    prompt = _text(user, 2) or _text(_fields(_field(user, 3)), 1)
                    cwd = _workspace(_text(_fields(_field(user, 12)), 12))
                    yield True, prompt, ts, 0, cwd
                else:  # MODEL_RESPONSE
                    response = _fields(_field(fields, 20))
                    yield False, _text(response, 1) or _text(response, 8), ts, len(response[7]), None
            except (AttributeError, OverflowError, TypeError, ValueError, OSError):
                continue  # 单条无法解析时,后续问答仍然可读
