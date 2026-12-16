import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import ccnb
import workspace


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="ccnb-workspace-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "repo"
        self.root.mkdir()
        self.worktrees = self.root.parent / "worktrees"
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Notebook Test")
        self.git("config", "user.email", "test@example.invalid")
        (self.root / "subdir").mkdir()
        (self.root / "subdir" / "file.txt").write_text("base\n")
        (self.root / "before name.txt").write_text("a file to rename\n")
        self.git("add", ".")
        self.git("commit", "-m", "base")

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.root), *args], check=True, capture_output=True, text=True).stdout

    def test_changes_keep_staged_unstaged_and_untracked_separate(self):
        file = self.root / "subdir" / "file.txt"
        file.write_text("staged\n")
        self.git("add", "subdir/file.txt")
        file.write_text("working\n")
        (self.root / "-new file.txt").write_text("new\n")
        self.git("mv", "before name.txt", "after name.txt")
        result = workspace.status(str(file.parent))
        self.assertEqual((result["root"], result["branch"]), (str(self.root), "main"))
        rows = {row["path"]: row for row in result["files"]}
        self.assertEqual(rows["after name.txt"]["previous"], "before name.txt")
        self.assertEqual((rows["subdir/file.txt"]["staged"], rows["subdir/file.txt"]["unstaged"]), ("M", "M"))
        self.assertTrue(rows["-new file.txt"]["untracked"])
        self.assertIn("+staged", workspace.diff(str(self.root), "subdir/file.txt", "staged")["diff"])
        self.assertIn("+working", workspace.diff(str(self.root), "subdir/file.txt", "unstaged")["diff"])
        self.assertIn("+new", workspace.diff(str(self.root), "-new file.txt", "untracked")["diff"])
        with self.assertRaises(ValueError):
            workspace.diff(str(self.root), "../file.txt", "untracked")

    def test_new_session_in_worktree_keeps_project_and_original_index(self):
        file = self.root / "subdir" / "file.txt"
        file.write_text("staged\n")
        self.git("add", "subdir/file.txt")
        file.write_text("working\n")
        before = self.git("status", "--porcelain")
        project = str(file.parent)
        prefs = {"cli": "dsh", "model": {}, "effort": {}}
        with (patch.object(ccnb, "WORKTREES", self.worktrees), patch.object(ccnb, "cli_prefs", return_value=prefs),
              patch.object(ccnb.dsh, "create", return_value="session-dsh-test") as dsh_create,
              patch.object(ccnb.term, "new_session", return_value="codex-test") as codex_create,
              patch.object(ccnb.term, "list_sessions", return_value=[{"name": "codex-test", "launch_sid": "codex-test"}])):
            dsh_result = ccnb.new_web_session({"cwd": project, "worktree": "HEAD"})
            codex_result = ccnb.new_web_session({"cli": "codex", "cwd": project, "worktree": "main"})
        for result in (dsh_result, codex_result):
            checkout = result["worktree"]
            self.assertEqual(workspace.project_for(checkout["cwd"], self.worktrees), project)
            self.assertEqual((Path(checkout["cwd"]) / file.name).read_text(), "base\n")
            self.assertEqual(workspace.status(checkout["cwd"])["files"], [])
        dsh_create.assert_called_once_with(dsh_result["worktree"]["cwd"])
        self.assertEqual(codex_create.call_args.args[0], codex_result["worktree"]["cwd"])
        self.assertEqual(self.git("status", "--porcelain"), before)
        self.assertEqual(file.read_text(), "working\n")
