"""Cancellable file transfers and workspace-scoped attachment paths."""
import base64
import json
import os
import re
import shutil
import tempfile
import threading
import time
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


MAX_FILES = 5
MAX_BYTES = 20 * 1024 * 1024
CHUNK_BYTES = 64 * 1024
STAGED_AGE = 3600
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp", "image/gif"}
TOKEN = re.compile(r"[a-f0-9]{32}")


def filename(name):
    if (not isinstance(name, str) or name in ("", ".", "..") or
            re.search(r"[/\\\x00-\x1f\x7f]", name) or len(name.encode()) > 240):
        raise ValueError("文件名无效")
    return name


def workspace_path(root, name):
    path = Path(name)
    path = (root / path).resolve()
    if not path.is_relative_to(root):
        raise ValueError("请选择当前会话工作目录内的位置")
    return path


def publish(source, root, folder, name, make_dirs=False):
    """Publish a complete file without replacing an existing path."""
    parts = folder.relative_to(root).parts
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as stack:
        fd = os.open(root, flags)
        stack.callback(os.close, fd)
        for part in parts:
            if make_dirs:
                try:
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            fd = os.open(part, flags, dir_fd=fd)
            stack.callback(os.close, fd)
        temp = ".meownotebook-" + os.urandom(16).hex() + ".part"
        target = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
        try:
            with os.fdopen(target, "wb") as out, source.open("rb") as data:
                shutil.copyfileobj(data, out, CHUNK_BYTES)
            try:
                os.link(temp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
            except FileExistsError as exc:
                raise ValueError(f"目标目录已有同名文件：{name}") from exc
        finally:
            os.unlink(temp, dir_fd=fd)
    return folder / name


@dataclass
class Transfer:
    owner: str
    root: Path
    name: str
    size: int
    image: str
    directory: Optional[Path]
    created: float
    receiving: bool = True
    canceled: bool = False
    staged: Optional[Path] = None
    saved: Optional[Path] = None


class Uploads:
    def __init__(self, staging, canonical=lambda sid: sid):
        self.staging = staging
        self.canonical = canonical
        self.lock = threading.Lock()
        self.transfers = {}
        self.canceled = {}

    def _owned(self, owner, root, item):
        return item.root == root and self.canonical(item.owner) == self.canonical(owner)

    def _expect(self, owner, root, token):
        item = self.transfers.get(token)
        if not item or not self._owned(owner, root, item) or item.canceled or item.receiving:
            raise ValueError("附件已失效，请重新选择文件")
        return item

    def _clean(self):
        cutoff = time.time() - STAGED_AGE
        for token, transfer in list(self.transfers.items()):
            if not transfer.receiving and transfer.created < cutoff:
                if transfer.staged:
                    transfer.staged.unlink(missing_ok=True)
                del self.transfers[token]
        self.canceled = {token: at for token, at in self.canceled.items() if at >= cutoff}

    def cleanup_loop(self):
        while True:
            cutoff = time.time() - STAGED_AGE
            with self.lock:
                self._clean()
                live = {item.staged for item in self.transfers.values()}
                for path in self.staging.glob("stage-*.part"):
                    try:
                        if path not in live and path.stat().st_mtime < cutoff:
                            path.unlink()
                    except FileNotFoundError:
                        pass
            time.sleep(60)

    def receive(self, owner, root, token, name, size, read, directory=None, image=""):
        if not TOKEN.fullmatch(token) or not 0 <= size <= MAX_BYTES:
            raise ValueError("单个文件大小上限为 20 MiB")
        name = filename(name)
        if directory is not None:
            directory = workspace_path(root, directory)
            if not directory.is_dir():
                raise ValueError("上传目录不存在")
        if image and (image not in IMAGE_TYPES or not 0 < size <= 6 * 1024 * 1024):
            raise ValueError("DSH 图片格式不支持，或大小超出 6 MiB")
        item = Transfer(owner, root, name, size, image, directory, time.time())
        with self.lock:
            self._clean()
            if token in self.transfers or token in self.canceled:
                raise ValueError("上传已取消或已接收，请重新选择文件")
            if sum(upload.size for upload in self.transfers.values() if upload.receiving or upload.staged) + size > 512 * 1024 * 1024:
                raise ValueError("暂存区已满，请移除不再需要的附件后再试")
            self.transfers[token] = item
        temp = None
        try:
            self.staging.mkdir(mode=0o700, parents=True, exist_ok=True)
            with self.lock:
                if item.canceled:
                    raise ValueError("上传已取消")
                out = tempfile.NamedTemporaryFile(dir=self.staging, prefix="stage-", suffix=".part", delete=False)
                temp = item.staged = Path(out.name)
            with out:
                remaining = size
                while remaining:
                    if item.canceled:
                        raise ValueError("上传已取消")
                    chunk = read(min(remaining, CHUNK_BYTES))
                    if not chunk:
                        raise ValueError("连接中断，文件未传完")
                    out.write(chunk)
                    remaining -= len(chunk)
            with self.lock:
                if item.canceled:
                    raise ValueError("上传已取消")
                item.receiving = False
                item.created = time.time()
            return {"ok": True}
        except BaseException:
            if temp:
                temp.unlink(missing_ok=True)
            with self.lock:
                self.transfers.pop(token, None)
            raise

    def cancel(self, owner, root, token):
        with self.lock:
            self._clean()
            item = self.transfers.get(token)
            if item and not self._owned(owner, root, item):
                raise ValueError("附件不属于此会话")
            if item and item.saved:
                return {"saved": str(item.saved)}
            self.canceled[token] = time.time()
            if item:
                item.canceled = True
                if item.staged:
                    item.staged.unlink(missing_ok=True)
                if not item.receiving:
                    del self.transfers[token]
            return {"ok": True}

    def save_file(self, owner, root, token):
        with self.lock:
            item = self._expect(owner, root, token)
            if item.directory is None:
                raise ValueError("请选择项目文件上传入口")
            if item.saved is None:
                item.saved = publish(item.staged, root, item.directory, item.name)
                item.staged.unlink(missing_ok=True)
                item.staged = None
            return {"ok": True, "path": str(item.saved)}

    def message(self, owner, root, text, tokens, existing, dsh=False):
        if (not isinstance(tokens, list) or not isinstance(existing, list) or
                len(tokens) + len(existing) > MAX_FILES or
                any(not isinstance(token, str) or not TOKEN.fullmatch(token) for token in tokens) or
                any(not isinstance(path, str) or not path for path in existing)):
            raise ValueError("一条消息最多添加 5 个文件")
        refs = [workspace_path(root, path) for path in dict.fromkeys(existing)]
        if any(not path.is_file() for path in refs):
            raise ValueError("引用的文件已不存在")
        images = []
        with self.lock:
            items = [(token, self._expect(owner, root, token)) for token in dict.fromkeys(tokens)]
            if any(item.directory is not None for _, item in items):
                raise ValueError("请从文件面板引用项目文件")
            native = [item for _, item in items if item.image] if dsh else []
            if len(native) > 4 or sum(item.size for item in native) > 6 * 1024 * 1024:
                raise ValueError("每条消息最多附 4 张 DSH 图片，合计 6 MiB")
            for token, item in items:
                if dsh and item.image:
                    images.append({"name": item.name, "mediaType": item.image,
                                   "data": base64.b64encode(item.staged.read_bytes()).decode()})
                    continue
                if item.saved is None:
                    folder = root / ".meownotebook" / "uploads" / token
                    item.saved = publish(item.staged, root, folder, item.name, make_dirs=True)
                    item.staged.unlink(missing_ok=True)
                    item.staged = None
                refs.append(item.saved)
        if refs:
            links = "\n".join("- " + json.dumps(str(path), ensure_ascii=False) for path in refs)
            text = (text.rstrip() or "请读取本条消息附带的文件。") + "\n\n文件（会话所在服务器的路径）：\n" + links
        return text, images
