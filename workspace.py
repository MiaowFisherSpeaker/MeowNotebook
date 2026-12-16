"""Read Git changes and create separate checkouts for Notebook sessions."""
import json
import os
import re
import subprocess
import tempfile
import uuid
from pathlib import Path


DIFF_LIMIT = 200_000
FILE_LIMIT = 500


def _git(cwd, *args, codes=(0,), timeout=12, limit=None):
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_OPTIONAL_LOCKS="0", LC_ALL="C")
    with tempfile.TemporaryFile() as out:
        try:
            result = subprocess.run(["git", "--literal-pathspecs", "-c", "core.hooksPath=/dev/null", *args],
                                    cwd=cwd, env=env, stdout=out, stderr=subprocess.PIPE, timeout=timeout)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ValueError(f"无法运行 Git: {exc}") from exc
        if result.returncode not in codes:
            message = result.stderr.decode("utf-8", errors="replace").strip()
            raise ValueError(message or "Git 操作失败")
        out.seek(0)
        return out.read() if limit is None else out.read(limit)


def _directory(cwd):
    path = Path(cwd).expanduser()
    if not path.is_absolute() or not path.is_dir():
        raise ValueError("需要已有项目的绝对目录")
    return path.resolve()


def _root(cwd):
    return Path(os.fsdecode(_git(cwd, "rev-parse", "--show-toplevel").removesuffix(b"\n"))).resolve()


def status(cwd):
    cwd = _directory(cwd)
    try:
        root = _root(cwd)
    except ValueError:
        return {"available": False, "cwd": str(cwd)}
    records = iter(_git(root, "status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all").split(b"\x00"))
    header = next(records, b"").decode("utf-8", errors="replace")
    branch = header.removeprefix("## ").split("...", 1)[0]
    changes = []
    for record in records:
        if not record:
            continue
        stage, unstaged = chr(record[0]), chr(record[1])
        path = record[3:].decode("utf-8", errors="replace")
        previous = next(records, b"").decode("utf-8", errors="replace") if "R" in (stage, unstaged) or "C" in (stage, unstaged) else ""
        changes.append({"path": path, "previous": previous, "staged": stage, "unstaged": unstaged, "untracked": stage == "?"})
    return {"available": True, "cwd": str(cwd), "root": str(root), "branch": branch,
            "files": changes[:FILE_LIMIT], "total": len(changes)}


def _relative(name):
    path = Path(name)
    if not name or path.is_absolute() or not path.parts or ".." in path.parts or "\x00" in name:
        raise ValueError("请选择工作区内的文件")
    return path


def diff(cwd, name, scope, previous=""):
    root = _root(_directory(cwd))
    path = _relative(name)
    flags = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"]
    if scope == "untracked":
        target = root / path
        if not target.is_symlink() and not target.is_file():
            raise ValueError("该项目不是可预览的普通文件")
        if not target.parent.resolve().is_relative_to(root):
            raise ValueError("文件不在工作区内")
        raw = _git(root, *flags, "--no-index", "--", "/dev/null", str(path), codes=(0, 1), limit=DIFF_LIMIT + 1)
    elif scope in ("staged", "unstaged"):
        paths = [str(path)]
        if previous:
            paths.append(str(_relative(previous)))
        if scope == "staged":
            flags.append("--cached")
        raw = _git(root, *flags, "--", *paths, limit=DIFF_LIMIT + 1)
    else:
        raise ValueError("不支持的改动类型")
    return {"diff": raw[:DIFF_LIMIT].decode("utf-8", errors="replace"), "truncated": len(raw) > DIFF_LIMIT}


def project_for(cwd, directory):
    if not cwd:
        return None
    try:
        relative = Path(cwd).relative_to(directory)
        if not relative.parts:
            return None
        record = json.loads((directory / (relative.parts[0] + ".json")).read_text(encoding="utf-8"))
        return record["project"]
    except (OSError, ValueError, TypeError, KeyError):
        return None


def create_worktree(cwd, base, directory):
    cwd = _directory(cwd)
    root = _root(cwd)
    commit = _git(root, "rev-parse", "--verify", "--end-of-options", (base or "HEAD") + "^{commit}").decode().strip()
    subdir = cwd.relative_to(root)
    if subdir.parts and _git(root, "cat-file", "-t", f"{commit}:{subdir}").strip() != b"tree":
        raise ValueError("起点提交中没有这个项目子目录")
    project = project_for(str(cwd), directory) or str(cwd)
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", Path(project).name).strip("-")[:36] or "project"
    name = f"{slug}-{uuid.uuid4().hex[:10]}"
    checkout = directory / name
    branch = f"meownotebook/{name}"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    _git(root, "worktree", "add", "--no-track", "-b", branch, str(checkout), commit, timeout=50)
    record = {"project": project, "cwd": str(checkout / subdir), "branch": branch}
    (directory / (name + ".json")).write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
    return record
