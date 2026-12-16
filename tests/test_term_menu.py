import shlex
import shutil
import time
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch

import term


def pane(lines):
    return SimpleNamespace(stdout="\n".join(lines) + "\n")


class MenuTest(unittest.TestCase):
    def test_long_menu_and_wrapped_descriptions(self):
        head = ["Question line %d" % n for n in range(20)]
        lines = head + [""]
        for n in range(1, 25):
            lines.extend([("› " if n == 1 else "  ") + f"{n:2}. Choice",
                          "      first line", "      second line", ""])
        lines.append("Enter to select · Esc to cancel")
        menu = term.parse_screen(lines, "codex")["menu"]
        self.assertEqual(menu["head"], "\n".join(head))
        self.assertEqual(len(menu["options"]), 24)
        self.assertTrue(menu["options"][0]["sel"])
        self.assertEqual(menu["options"][-1]["desc"], "first line second line")
        self.assertEqual(menu["foot"], lines[-1])

    def test_ready_prompt_supersedes_old_choices(self):
        for cli, marker in (("codex", "›"), ("agy", ">"), ("claude", "❯")):
            with self.subTest(cli=cli):
                st = term.parse_screen([marker + " 1. old", "  2. old", "──────── Title ──", marker + " ask"], cli)
                self.assertTrue(st["ready"])
                self.assertIsNone(st["menu"])
                if cli == "claude":
                    self.assertEqual(st["title"], "Title")

    def test_claude_numbered_menu_and_tabs(self):
        lines = ["─────────────", "←  ☐ Color  ☐ Size  ✔ Submit  →", "Choose",
                 "❯ 1. [ ] Green", "     wrapped", "  2. [ ] Blue ✔",
                 "─────────────", "    Next", "    Enter to select"]
        raw = lines.copy()
        raw[1] = raw[1].replace("☐ Color", "\x1b[48;5;9m☐ Color\x1b[0m")
        menu = term.parse_screen(lines, raw=raw)["menu"]
        self.assertTrue(menu["tabs"][0]["cur"])
        self.assertEqual(menu["head"], "Choose")
        self.assertTrue(menu["options"][1]["chosen"])
        self.assertEqual(menu["options"][-1]["text"], "Next")
        self.assertEqual(menu["foot"], "Enter to select")
        self.assertEqual(len(menu["options"]), 3)
        self.assertFalse(term.parse_screen(["─────────────", "❯ 1. Yes", "  2. No"])["ready"])

    def test_selected_next_keeps_numbered_options(self):
        menu = term.parse_screen(["Choose", "  1. A", "  2. B", "─────────────", "  ❯ Next"])["menu"]
        self.assertEqual([o["text"] for o in menu["options"]], ["1. A", "2. B", "Next"])
        self.assertTrue(menu["options"][-1]["sel"])

    def test_previous_complete_menu_is_not_resurrected(self):
        live = ["  3. C", "  4. D", "Enter to select"]
        old = ["› 1. Old", "  2. Old", "  3. Old", "Enter to select", "Something else"]
        with patch.object(term, "tmux", side_effect=[pane(live), pane(old + live)]):
            self.assertIsNone(term.screen_state("test", "codex")["menu"])

    def test_adjacent_prompt_is_not_an_option(self):
        lines = ["› earlier user message", "  1. One", "› 2. Two", "   continued"]
        opts = term.parse_screen(lines, "codex")["menu"]["options"]
        self.assertEqual([o["text"] for o in opts], ["1. One", "2. Two"])
        self.assertEqual(opts[-1]["desc"], "continued")

    def test_partial_menu_with_selected_row_above_view(self):
        live = ["  3. C", "  4. D", "Enter to select"]
        with patch.object(term, "tmux", side_effect=[pane(live), pane(["Which?", "› 1. A", "  2. B"] + live)]) as tmux:
            menu = term.screen_state("test", "codex")["menu"]
        self.assertEqual(len(menu["options"]), 4)
        self.assertEqual(menu["head"], "Which?")
        self.assertIn("-J", tmux.call_args_list[0].args)
        self.assertIn("-S", tmux.call_args_list[1].args)

    def test_history_is_not_used_when_stale_or_unrelated(self):
        live = ["› 3. C", "  4. D", "Enter to select"]
        for full in (["  1. A"] + live, ["› 1. Old", "  2. B"] + live,
                     ["  1. A", "  2. B"] + live[:-1] + ["Enter to confirm"]):
            with self.subTest(full=full), patch.object(term, "tmux", side_effect=[pane(live), pane(full)]):
                menu = term.screen_state("test", "codex")["menu"]
                self.assertEqual(len(menu["options"]), 2)
        with patch.object(term, "tmux", return_value=pane(["  3. C", "› prompt"])) as tmux:
            self.assertTrue(term.screen_state("test", "codex")["ready"])
            tmux.assert_called_once()

    def test_selection_validated_against_current_question(self):
        original = term.parse_screen(["Which?", "› 1. A", "  2. B"], "codex")
        moved = term.parse_screen(["Which?", "  1. A", "› 2. B"], "codex")
        rev = original["menu"]["revision"]
        with patch.object(term, "screen_state", return_value=moved), patch.object(term, "send_keys") as keys:
            term.choose("test", 0, rev)
            keys.assert_called_once_with("test", ["Up", "Enter"])
        changed = term.parse_screen(["Different?", "› 1. A", "  2. B"], "codex")
        with patch.object(term, "screen_state", return_value=changed), patch.object(term, "send_keys") as keys:
            for func in (term.choose, term.goto_tab):
                with self.assertRaisesRegex(ValueError, "已变化"):
                    func("test", 1, rev)
            keys.assert_not_called()

    @unittest.skipUnless(shutil.which("tmux"), "tmux unavailable")
    def test_real_clipped_tmux_pane(self):
        lines = ["Which?", "  1. A", "  2. B", "  3. C", "› 4. " + "word" * 13, "  5. E", "Enter to select"]
        with patch.object(term, "SOCKET", "meow-test-" + uuid.uuid4().hex):
            try:
                term.tmux("new-session", "-d", "-s", "test", "-x", "40", "-y", "5",
                          "printf %s " + shlex.quote("\n".join(lines)) + " && sleep 10", check=True)
                for _ in range(40):
                    menu = term.screen_state("test", "codex")["menu"]
                    if menu:
                        break
                    time.sleep(.025)
                self.assertEqual(menu["head"], "Which?")
                self.assertEqual(len(menu["options"]), 5)
                self.assertEqual(menu["options"][3]["text"], lines[4][2:])
            finally:
                term.tmux("kill-server")
