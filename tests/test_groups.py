"""群聊的测试:命令行用假的代替,不耗额度。运行:python3 -m unittest tests.test_groups -v"""
import json
import os
import stat
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

TMP = Path(tempfile.mkdtemp(prefix="ccnb-groups-test-"))
os.environ["CCNB_GROUPS_DIR"] = str(TMP / "data")
os.environ["CCNB_GROUPS_PACE"] = "0"
os.environ["CCNB_GROUPS_TIMEOUT"] = "5"
FAKE = TMP / "fake"
FAKE.write_text(r'''#!/usr/bin/env python3
import json, os, sys, time
cli = os.path.basename(sys.argv[0]); a = sys.argv[1:]
stdin = sys.stdin.read()
prompt = stdin if cli != "agy" else a[a.index("-p") + 1]
full = prompt + "".join(a[a.index(k) + 1] for k in ("--system-prompt", "--append-system-prompt") if k in a)
d = os.environ["FAKE_DIR"]
open(os.path.join(d, "calls.jsonl"), "a").write(json.dumps({"cli": cli, "args": a, "prompt": full}) + "\n")
plan = json.load(open(os.path.join(d, "plan.json")))
if cli == "claude" and plan.get("rec") and "--mcp-config" in a:
    m = open(a[a.index("--mcp-config") + 1]).read()
    open(os.path.join(d, "mcp.json"), "w").write(m)
    open(os.path.join(d, "rec.txt"), "w").write(json.loads(m)["mcpServers"]["meow"]["env"]["CCNB_REC"])
if cli == "claude" and plan.get("edit") and "--append-system-prompt" in a:
    open("README.md", "w").write(plan["edit"])
    os.makedirs("groupchat", exist_ok=True)
    open("groupchat/new.md", "w").write("新")
open(os.path.join(d, "cwd-" + cli), "w").write(os.getcwd())
if plan.get("sleep"): time.sleep(plan["sleep"])
if cli in plan.get("fail", []): sys.stderr.write("boom"); sys.exit(1)
if "主导这次攻坚" in full and "决定下一步" in full and "lead" in plan:
    n = sum("主导这次攻坚" in json.loads(x)["prompt"] and ("看看群主最近说的话" in json.loads(x)["prompt"] or "这是第一步" in json.loads(x)["prompt"]) for x in open(os.path.join(d, "calls.jsonl")))
    out = dict({"content": "判断", "next": "assign", "assignments": [], "questions": [], "tasks": [], "remember": []}, **plan["lead"][min(n, len(plan["lead"])) - 1])
elif "这一步你是审稿人" in full: out = {"problems": plan.get("problems", [])}
elif "最终交付报告" in full: out = {"title": "标题", "report": plan["long"] + (" 改过" if "审稿意见" in full else "")}
elif "你的活:" in full: out = {"content": cli + " 的方案 " + plan.get("work", ""), "tasks": [], "remember": []}
elif '"report"' in full and "替群聊" in full: out = {"report": plan.get("report", "汇报正文")}
elif "收尾单" in full and "替群聊" in full: out = plan.get("brief", {"conclusions": [], "decisions": [], "unfinished": ["没"]})
elif "传话员" in full: out = plan["route"]
elif "起草" in full: out = plan["draft"]
else: out = dict({"action": "pass", "messages": [], "reply_to": 0, "remember": [], "tasks": []}, **plan.get(cli, {}))
if cli == "claude":
    for u in plan.get("open", []):
        print(json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t" + u, "name": "WebFetch", "input": {"url": u}}]}}))
        print(json.dumps({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t" + u, "is_error": u in plan.get("open_fail", [])}]}}))
    print(json.dumps({"type": "result", "is_error": False, "structured_output": out, "modelUsage": {"m": {"inputTokens": 10, "outputTokens": 20, "cacheReadInputTokens": 1000, "cacheCreationInputTokens": 50, "cacheCreationEphemeral1hInputTokens": 50}}}))
elif cli == "codex":
    print(json.dumps({"type": "item.completed", "item": {"type": "command_execution", "command": "ls"}}))
    for u in plan.get("open", []):
        print(json.dumps({"type": "item.completed", "item": {"type": "web_search", "action": {"type": "open_page", "url": u}}}))
    print(json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": json.dumps(out)}}))
    print(json.dumps({"type": "turn.completed", "usage": {"input_tokens": 100, "cached_input_tokens": 40, "output_tokens": 2}}))
else:
    print(json.dumps({"status": "SUCCESS", "response": json.dumps(out), "structured_output": out, "usage": {"input_tokens": 30, "output_tokens": 1}}))
''')
FAKE.chmod(0o755)
for n in ("claude", "codex", "agy"):
    (TMP / n).symlink_to(FAKE)
os.environ.update(CC_BIN=str(TMP / "claude"), CODEX_BIN=str(TMP / "codex"), AGY_BIN=str(TMP / "agy"), FAKE_DIR=str(TMP),
                  CC_HOME=str(TMP / "cchome"))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import groups as G  # noqa: E402
import qqbot  # noqa: E402
qqbot.CONFIG, qqbot.STATE = TMP / "qqbot.json", TMP / "qqbot-state.json"  # 绝不碰真实的 QQ 配置和状态

PROJ = TMP / "proj"
PROJ.mkdir()
(PROJ / "README.md").write_text("项目说明 MARK-README")
(PROJ / ".env").write_text("SECRET")
(TMP / "outside.txt").write_text("OUTSIDE")
(PROJ / "link.txt").symlink_to(TMP / "outside.txt")
SAY = {"action": "say", "messages": ["你好"]}


def plan(**kw):
    (TMP / "plan.json").write_text(json.dumps(kw))


def calls():
    f = TMP / "calls.jsonl"
    return [json.loads(x) for x in f.read_text().splitlines()] if f.exists() else []


def wait(g, t=15):
    end = time.time() + t
    while (g.running or g.reporting) and time.time() < end:
        time.sleep(0.02)
    assert not g.running
    time.sleep(0.1)


class T(unittest.TestCase):
    def setUp(self):
        (TMP / "calls.jsonl").unlink(missing_ok=True)
        for f in (G.USAGE, G.MEMORY, G.QQ_PENDING):
            f.unlink(missing_ok=True)
        plan()
        self.p = {x["cli"]: x["id"] for x in G.people()[:3]}

    def mk(self, name="测试群", clis=("claude", "codex", "agy"), cwd=PROJ, **kw):
        return G.create_group({"cwd": str(cwd), "name": name, "members": [self.p[c] for c in clis], **kw})

    def ai(self, g):
        return [m for m in g.msgs if m["from"] not in ("user", "system")]

    def test_cap_and_resume(self):
        plan(claude=SAY, codex=SAY, agy=SAY)
        g = self.mk(cap=5)
        g.user_says("开始")
        wait(g)
        self.assertEqual(len(self.ai(g)), 5)
        self.assertIn("发言 5 次", g.msgs[-1]["text"])
        g.user_says("继续")
        wait(g)
        self.assertEqual(len(self.ai(g)), 10)

    def test_all_pass_ends(self):
        g = self.mk()
        g.user_says("有人吗")
        wait(g)
        self.assertEqual(self.ai(g), [])
        self.assertLessEqual(len(calls()), 4)  # 每人一次 + 冷场一次

    def test_called_first(self):
        plan(agy=SAY)
        g = self.mk()
        g.user_says("@Gemini 你先说")
        wait(g)
        self.assertEqual(calls()[0]["cli"], "agy")

    def test_mention_boundary(self):
        self.assertTrue(G.mentions("@Claude你说", "Claude"))
        self.assertFalse(G.mentions("@Claude2 你说", "Claude"))

    def test_links(self):
        u = "https://a.com/x"
        plan(claude={"action": "say", "messages": [f"看 [这里]({u}) 和 https://b.com/y。"]}, open=[u + "/", "https://c.com"])
        g = self.mk(clis=("claude",), cap=1)
        g.user_says("hi")
        wait(g)
        self.assertEqual([(x["url"], x["opened"]) for x in self.ai(g)[0]["links"]], [(u, True), ("https://b.com/y", False)])
        plan(claude={"action": "say", "messages": [u]}, open=[u], open_fail=[u])
        g.user_says("hi")
        wait(g)
        self.assertFalse(self.ai(g)[1]["links"][0]["opened"])  # 打开失败不算
        self.assertEqual(G.urls_in("搜到 https://c.com/z,没看过;`https://d.com/q?a=1&b=[2]`，https://e.com/中文"),
                         ["https://c.com/z", "https://d.com/q?a=1&b=[2]", "https://e.com/"])
        self.assertEqual(G.urls_in("x https://en.wikipedia.org/wiki/A_(b)) 完"), ["https://en.wikipedia.org/wiki/A_(b)"])

    def test_memory_isolation(self):
        plan(claude={"remember": [{"text": "群A的秘密", "share": "all"}]})
        a = self.mk("甲群", ("claude",))
        a.user_says("记住")
        wait(a)
        m = G.memories(self.p["claude"])[0]
        self.assertEqual((m["scope"], m["wants"]), ("group", "all"))  # 申请放开,但还没生效
        plan()
        b = self.mk("乙群", ("claude",))
        b.user_says("你知道什么")
        wait(b)
        self.assertNotIn("群A的秘密", calls()[-1]["prompt"])
        G.memory_op({"id": m["id"], "op": "scope", "scope": "project"})
        self.assertEqual(len(G.visible_memories(self.p["claude"], b.d)), 1)
        self.assertEqual(G.visible_memories(self.p["codex"], a.d), [])  # 别人看不到
        other = TMP / "proj2"
        other.mkdir(exist_ok=True)
        c = self.mk("丙群", ("claude",), cwd=other)
        self.assertEqual(G.visible_memories(self.p["claude"], c.d), [])

    def test_failure_and_absence(self):
        plan(codex=SAY, fail=["claude"])
        g = self.mk(clis=("claude", "codex"), cap=3)
        g.user_says("hi")
        wait(g)
        self.assertTrue(all(m["from"] == self.p["codex"] for m in self.ai(g)))
        plan(fail=["claude", "codex"])
        g.user_says("hi")
        wait(g)
        self.assertIn("没能回答", g.msgs[-1]["text"])

    def test_pause_kills(self):
        plan(claude=SAY, sleep=4)
        g = self.mk(clis=("claude",))
        g.user_says("hi")
        time.sleep(0.6)
        t = time.time()
        g.pause()
        time.sleep(0.5)
        self.assertLess(time.time() - t, 2)
        self.assertFalse(g.running)
        self.assertEqual(self.ai(g), [])
        self.assertFalse(G._procs.get(g.id))
        plan(claude=SAY)
        g.user_says("再来")  # 暂停后马上再开
        wait(g)
        self.assertEqual(len(self.ai(g)), 2)  # 回一次 + 冷场时再开一次口

    def test_daily_limit(self):
        plan(claude=SAY, codex=SAY)
        g = self.mk(clis=("claude", "codex"), daily=3, cap=50)
        g.user_says("hi")
        wait(g)
        self.assertEqual(len(calls()), 3)
        self.assertIn("到上限", g.msgs[-1]["text"])

    def test_turns_not_bubbles(self):
        """上限数的是发言次数,一次发言几条消息都只算一次;0 = 不限,由每日上限兜底。"""
        plan(claude={"action": "say", "messages": ["1", "2", "3"]}, codex={"action": "say", "messages": ["a", "b"]})
        g = self.mk(clis=("claude", "codex"), cap=2)
        g.user_says("hi")
        wait(g)
        self.assertEqual((g.ai_count, len(self.ai(g))), (2, 5))
        self.assertEqual([bool(m.get("meta")) for m in self.ai(g)].count(True), 2)
        G.update_group(g, {"cap": 0, "daily": 30})
        g.user_says("放开聊")
        wait(g, 30)
        self.assertIn("到上限", g.msgs[-1]["text"])
        self.assertGreater(g.ai_count, 20)

    def test_tasks_flexible(self):
        g = self.mk(tasks=[{"title": "查许可", "owner": self.p["codex"]}])
        c, x, y = (G.person(self.p[k]) for k in ("claude", "codex", "agy"))
        t = g.d["tasks"][0]["id"]

        def st():
            return g.d["tasks"][0]["status"]
        U = {"op": "update", "id": t, "title": "", "owner": "", "status": "", "note": ""}
        g._apply_tasks(y, [{**U, "status": "done"}])  # 不是自己的,不能动
        self.assertEqual(st(), "todo")
        g._apply_tasks(x, [{**U, "status": "done", "note": "查完了"}])  # 自己的,但不能自己宣布完成
        self.assertEqual((st(), g.d["tasks"][0]["result"]), ("review", "查完了"))
        g._apply_tasks(x, [{**U, "status": "dropped"}])
        self.assertEqual(st(), "review")
        g._apply_tasks(c, [{**U, "title": "只查 Zenodo 的许可", "owner": "@gemini", "status": "doing"},
                           {**U, "op": "add", "title": "新任务", "owner": "Codex"}, {**U, "op": "add", "title": "新任务"}])
        self.assertEqual([(q["title"], q["owner"], q["status"]) for q in g.d["tasks"]],
                         [("只查 Zenodo 的许可", y["id"], "doing"), ("新任务", x["id"], "todo")])  # 跟进人随便改;重名不重复加
        self.assertIn("Claude 更新任务", g.msgs[-1]["text"])
        g._apply_tasks(c, [{**U, "status": "done"}])
        self.assertEqual(st(), "done")
        g._apply_tasks(c, [{**U, "status": "doing"}])  # 做完的可以重开
        G.update_group(g, {"accept": "me"})
        g._apply_tasks(c, [{**U, "status": "done"}])
        self.assertEqual(st(), "review")  # 设成要我验收
        g.user_task({"op": "edit", "id": t, "status": "done"})
        g._apply_tasks(c, [{**U, "status": "doing", "title": "乱改"}])
        self.assertEqual((st(), g.d["tasks"][0]["title"]), ("done", "只查 Zenodo 的许可"))  # 群主定的谁都不能动
        g.user_task({"op": "edit", "id": t, "status": "todo"})
        g._apply_tasks(c, [{**U, "status": "doing"}])
        self.assertEqual(st(), "doing")
        self.assertGreater(len(g.d["tasks"][0]["log"]), 5)
        G.update_group(g, {"lead": self.p["agy"]})
        self.assertEqual(G.lead_of(g.d)["id"], self.p["agy"])

    def test_follow_up(self):
        """任务没完:跟进人被叫起来跟进,两次没人动就停;没有任务就不跟进。"""
        g = self.mk(tasks=[{"title": "没完的事"}])
        g.user_says("hi")
        wait(g)
        f = [c for c in calls() if "你来跟进" in c["prompt"]]
        self.assertEqual([c["cli"] for c in f], ["claude", "claude"])
        self.assertIn("还有 1 个任务没完", g.msgs[-1]["text"])
        (TMP / "calls.jsonl").unlink()
        g.user_task({"op": "edit", "id": g.d["tasks"][0]["id"], "status": "blocked"})  # 卡住的不反复催
        g.user_says("hi")
        wait(g)
        self.assertFalse([c for c in calls() if "你来跟进" in c["prompt"]])

    def test_schema_gemini_safe(self):
        """Gemini 不接受空的枚举值。"""
        def walk(x):
            if isinstance(x, dict):
                self.assertNotIn("", x.get("enum", []) if isinstance(x.get("enum"), list) else [])
                for v in x.values():
                    walk(v)
            elif isinstance(x, list):
                for v in x:
                    walk(v)
        walk([G.TURN_SCHEMA, G.REPORT_SCHEMA, G.DRAFT_SCHEMA, G.ROUTE_SCHEMA])

    def test_end(self):
        plan(claude=SAY, sleep=3)
        g = self.mk(clis=("claude", "agy"), tasks=[{"title": "留着的任务"}])
        g.user_says("旧话题 OLD-TOPIC", qq={"openid": "o", "id": "m", "ts": time.time()})
        time.sleep(0.6)
        t = time.time()
        g.end()
        self.assertLess(time.time() - t, 1)
        time.sleep(0.4)
        self.assertFalse(g.running or G._procs.get(g.id) or g.qq)
        self.assertEqual(self.ai(g), [])
        self.assertTrue(g.view()["ended"])
        self.assertEqual(g.d["tasks"][0]["title"], "留着的任务")
        (TMP / "calls.jsonl").unlink(missing_ok=True)
        plan(claude=SAY)
        g.user_says("新话题")
        wait(g)
        self.assertTrue(calls())
        self.assertFalse([c for c in calls() if "OLD-TOPIC" in c["prompt"]])  # 封存的不再给成员看
        G._groups.clear()
        G._loaded = False
        self.assertNotIn("OLD-TOPIC", G.build_turn(G.person(self.p["claude"]), G.group(g.id), "read"))  # 重启后也一样

    def test_end_with_report(self):
        plan(claude=SAY, report="终止汇报")
        g = self.mk(clis=("claude", "agy"), cap=1)
        g.user_says("聊 TOPIC-X")
        wait(g)
        g.end(report=True)
        for _ in range(100):
            if g.msgs[-1].get("kind") == "report":
                break
            time.sleep(0.05)
        self.assertEqual(g.msgs[-1]["text"], "终止汇报")
        self.assertIn("TOPIC-X", calls()[-1]["prompt"])
        self.assertEqual(g.recent(9), [])

    def test_end_cancels_report(self):
        plan(claude=SAY)
        g = self.mk(clis=("claude", "agy"), cap=1)
        g.user_says("hi")
        wait(g)
        plan(report="不该出现", sleep=2)
        import threading
        errs = []

        def job():
            try:
                G.make_report(g)
            except ValueError as e:
                errs.append(str(e))
        th = threading.Thread(target=job)
        th.start()
        time.sleep(0.5)
        g.end()
        th.join(5)
        self.assertEqual(errs, ["被终止了"])
        self.assertFalse([m for m in g.msgs if m.get("kind") == "report"])

    def test_models(self):
        old = G._prefs
        try:
            G._prefs = lambda: {"model": {"claude": "claude-opus-5-5"}, "effort": {"claude": "medium"}}
            self.assertEqual(G.resolve("claude", "", ""), ("claude-opus-5-5", "medium"))  # auto 跟着命令行的设定
            self.assertEqual(G.resolve("claude", "", "high"), ("claude-opus-5-5", "high"))
            self.assertEqual(G.resolve("claude", "claude-sonnet-5-5", ""), ("claude-sonnet-5-5", ""))  # 换了型号不硬套 auto 的强度
            self.assertEqual(G.resolve("agy", "", ""), ("", ""))
            g = self.mk()
            p = G.save_person({"name": "强者", "cli": "claude", "model": "claude-fable-5-2", "effort": "max"})
            G.update_group(g, {"members": [p["id"], self.p["claude"], self.p["agy"]]})
            g.user_says("hi")
            wait(g)
            c = [x["args"] for x in calls() if x["cli"] == "claude"]
            self.assertTrue(any(a[a.index("--model") + 1] == "claude-fable-5-2" and a[a.index("--effort") + 1] == "max" for a in c))
            self.assertTrue(any(a[a.index("--model") + 1] == "claude-opus-5-5" and a[a.index("--effort") + 1] == "medium" for a in c))
            self.assertTrue(all("--model" not in x["args"] for x in calls() if x["cli"] == "agy"))
            with self.assertRaises(ValueError):
                G.save_person({"id": p["id"], "effort": "ludicrous"})
            G._agy_models.update(ts=time.time(), list=[{"id": "gemini-4-neon-high", "label": "N"}, {"id": "gemini-x", "label": "X"}])
            self.assertEqual(G.efforts("agy", "gemini-4-neon-high"), [])
            self.assertTrue(G.efforts("agy", "gemini-x"))
        finally:
            G._prefs = old
            G._agy_models.update(ts=0, list=[])

    def test_toml(self):
        f = TMP / "c.toml"
        f.write_text('model = "a"\n[profiles.x]\nmodel = "b"\nmodel_reasoning_effort = "low"\n')
        self.assertEqual((G._toml_top(f, "model"), G._toml_top(f, "model_reasoning_effort")), ("a", ""))

    def test_records(self):
        seen = []

        def fake(op, a, root):
            seen.append((op, root))
            return "正文 sk-abcdefghijklmnopqrstuv 和 password: hunter22 完"
        old, G._records = G._records, fake
        try:
            plan(rec=True, sleep=1)
            g = self.mk("记录群")
            g.user_says("hi @Claude")
            time.sleep(0.6)
            tok = (TMP / "rec.txt").read_text().split(":")[1]
            self.assertIn(tok, (TMP / "mcp.json").read_text())

            def ask(op, **a):
                return G.http_post("/api/groups/rec", {"token": tok, "op": op, "args": a})
            r = ask("read_record", kind="sessions", id="x")["text"]
            self.assertNotIn("hunter22", r)
            self.assertNotIn("sk-abc", r)
            self.assertEqual(seen[-1][1], str(PROJ))  # 默认只看本项目
            other = TMP / "proj3"
            other.mkdir(exist_ok=True)
            o = self.mk("别的项目的群", cwd=other)
            self.assertNotIn(o.id, ask("list_records", kind="groups")["text"])
            with self.assertRaises(ValueError):
                ask("read_record", kind="groups", id=o.id)
            G.update_group(g, {"records": "all"})
            self.assertIn(o.id, ask("list_records", kind="groups")["text"])
            G.update_group(g, {"records": "off"})
            with self.assertRaises(ValueError):
                ask("list_records", kind="sessions")
            with self.assertRaises(ValueError):
                G.http_post("/api/groups/rec", {"token": "bad", "op": "list_records"})
            wait(g)
            with self.assertRaises(ValueError):  # 发完言令牌作废
                ask("list_records", kind="sessions")
            self.assertTrue(all("list_records" in c["prompt"] for c in calls()[:1]))
        finally:
            G._records = old
        self.assertTrue(G.in_scope("/a/b/c", "/a/b"))
        self.assertFalse(G.in_scope("/a/bc", "/a/b"))

    def test_ack(self):
        for t in ("收到,口径已对齐。", "@Claude 明白,报告里不会写。", "好的", "@Codex 提醒得对,学术用词不能太满。"):
            self.assertTrue(G.is_ack(t), t)
        for t in ("同意,但第二点有问题", "收到,另外补充一条", "明白,见 https://a.com", "好的方案要看数据?", "我反对"):
            self.assertFalse(G.is_ack(t), t)
        plan(claude={"action": "say", "messages": ["收到,已对齐。"]})
        g = self.mk(clis=("claude",))
        g.user_says("hi")
        wait(g)
        self.assertEqual(self.ai(g), [])

    def deep(self, **kw):
        return self.mk(mode="deep", reporter=self.p["agy"], **kw)

    def test_codex_leads_and_dsh_reports_without_claude(self):
        dsh = next(p for p in G.people() if p["cli"] == "dsh")
        codex = self.p["codex"]
        g = G.create_group({"name": "无 Claude", "cwd": str(PROJ), "mode": "deep", "gate": False,
                            "members": [codex, dsh["id"]], "lead": codex, "reporter": dsh["id"]})
        self.assertEqual((g.view()["lead_now"], g.view()["reporter_now"]), (codex, dsh["id"]))
        G.update_group(g, {"lead_jobs": 0})
        lead = G.person(codex)
        self.assertEqual(g._spare(lead, [(lead, {"title": "实现"})], True)[0][0]["id"], dsh["id"])
        g.post("user", "项目进度如何？")

        def report(_key, p, *_args, **_kwargs):
            if p["cli"] == "dsh":
                raise RuntimeError("DSH 暂时无法调用")
            self.assertEqual(p["cli"], "codex")
            return {"report": "项目继续推进"}, set(), {}

        with patch.object(G, "call_as", side_effect=report) as call:
            m = G.make_report(g)
        self.assertEqual([c.args[1]["cli"] for c in call.call_args_list], ["dsh", "codex"])
        self.assertEqual(m["from"], codex)
        self.assertIn("Codex 代写", m["text"])

    def test_add_deepseek_from_group_settings(self):
        with tempfile.TemporaryDirectory(prefix="ccnb-group-people-") as temp:
            path = Path(temp) / "people.json"
            existing = [p for p in G.people() if p["cli"] != "dsh"]
            G._write(path, existing)
            with patch.object(G, "PEOPLE", path):
                codex = self.p["codex"]
                g = self.mk(clis=("codex",))
                opt_in = {"members": [codex, G.NEW_DSH_MEMBER], "lead": G.NEW_DSH_MEMBER, "reporter": codex}
                with self.assertRaises(ValueError):
                    G.update_group(g, {**opt_in, "files": ["../outside.txt"]})
                self.assertEqual(G.people(), existing)
                self.assertEqual(g.d["members"], [codex])

                G.update_group(g, opt_in)
                dsh = next(p for p in G.people() if p["cli"] == "dsh")
                self.assertEqual(g.d["members"], [codex, dsh["id"]])
                self.assertEqual((g.d["lead"], g.d["reporter"]), (dsh["id"], codex))
                another = G.create_group({"name": "DSH 群", "cwd": str(PROJ), "members": [G.NEW_DSH_MEMBER],
                                          "reporter": G.NEW_DSH_MEMBER})
                self.assertEqual(another.d["members"], [dsh["id"]])
                self.assertEqual(another.d["reporter"], dsh["id"])
                self.assertEqual(sum(p["cli"] == "dsh" for p in G.people()), 1)

    def test_deep_flow(self):
        A = [{"to": n, "title": "方案" + n, "brief": "写", "need_sources": True} for n in ("Codex", "@gemini", "Claude", "不存在")]
        plan(lead=[{"content": "交底", "assignments": A, "questions": ["问一"]}, {"assignments": A}, {"assignments": A[:1]},
                   {"next": "deliver", "content": "提纲OUTLINE"}], long="长报告 https://x.com/a", problems=["夸大"], work="UNIQ")
        g = self.deep(cap=20)
        g.user_says("目标")
        wait(g)
        self.assertEqual(g.view()["deep"], "await")  # 先给群主过目
        self.assertEqual(len(calls()), 1)
        self.assertNotIn("--permission-mode", calls()[0]["args"])  # 出计划时只读
        self.assertIn("问一", self.ai(g)[0]["text"])
        g.user_says("可以,开工")
        wait(g, 30)
        w = [c for c in calls() if "你的活:" in c["prompt"]]
        self.assertEqual(len(w), 4)
        for c in w[:3]:
            self.assertNotIn("UNIQ", c["prompt"])  # 同一批互相看不见
        self.assertIn("UNIQ", w[3]["prompt"])  # 下一批看得到
        rep = g.msgs[-2]
        self.assertEqual((rep["kind"], rep["from"]), ("report", self.p["agy"]))
        self.assertIn("改过", rep["text"])  # 审稿后改了一版
        self.assertIn("没有成员打开过", rep["text"])
        self.assertIn("夸大", Path(rep["file"]).read_text())
        self.assertIn("OUTLINE", next(c for c in calls() if "最终交付报告" in c["prompt"])["prompt"])
        self.assertIn("报告交付了", g.msgs[-1]["text"])
        self.assertEqual({m["from"]: m["meta"]["nosrc"] for m in g.msgs if m.get("title", "").startswith("方案")},
                         {self.p["codex"]: False, self.p["agy"]: True, self.p["claude"]: True})  # 派了要查资料的活却没动过工具

    def test_deep_no_idle_wait(self):
        """没人干活之前不许停下来等群主;干过活以后可以等。"""
        A = [{"to": "Codex", "title": "t", "brief": "写", "need_sources": False}]
        plan(lead=[{}, {"next": "wait", "questions": ["q"]}, {"assignments": A}, {"next": "wait", "questions": ["拍板吧"]}], long="x")
        g = self.deep(cap=20, gate=False)
        g.user_says("目标")
        wait(g)
        self.assertTrue([c for c in calls() if "想停下来等群主" in c["prompt"]])
        self.assertTrue([m for m in g.msgs if m.get("title") == "t"])
        self.assertIn("等你拍板", g.msgs[-1]["text"])

    def test_deep_cap_still_delivers(self):
        A = [{"to": n, "title": "t", "brief": "写", "need_sources": False} for n in ("Codex", "Gemini", "Claude")]
        plan(lead=[{"assignments": A}], long="交付")
        g = self.deep(cap=7, gate=False)
        g.user_says("目标")
        wait(g, 30)
        self.assertEqual(g.msgs[-2]["kind"], "report")
        self.assertLessEqual(g.ai_count, 9)

    def test_deep_pause_and_end(self):
        A = [{"to": n, "title": "t", "brief": "写", "need_sources": False} for n in ("Codex", "Gemini")]
        plan(lead=[{"assignments": A}], long="x")
        g = self.deep(cap=20)
        g.user_says("目标")
        wait(g)
        plan(lead=[{"assignments": A}], long="x", sleep=3)
        g.start()
        time.sleep(0.6)
        g.end()
        time.sleep(0.5)
        self.assertFalse(g.running or g.working or G._procs.get(g.id))
        self.assertEqual(g.view()["deep"], "new")
        n = len(g.msgs)
        time.sleep(1)
        self.assertEqual(len(g.msgs), n)

    def test_deep_failures(self):
        plan(lead=[{}], long="x", fail=["claude"])
        g = self.deep(cap=20)
        g.user_says("目标")
        wait(g)
        self.assertIn("没能接着主导", g.msgs[-1]["text"])
        A = [{"to": n, "title": "t", "brief": "写", "need_sources": False} for n in ("Codex", "Gemini")]
        plan(lead=[{}, {"assignments": A}, {"next": "deliver"}], long="代写的", fail=["agy"])
        (TMP / "calls.jsonl").unlink()
        g = self.deep(cap=20, gate=False)
        g.user_says("目标")
        wait(g, 30)
        self.assertTrue([m for m in g.msgs if "没交上来" in m["text"]])
        rep = next(m for m in g.msgs if m.get("kind") == "report")
        self.assertIn("由 Claude 代写", rep["text"])

    def test_spend(self):
        G.SPEND.unlink(missing_ok=True)
        plan(claude=SAY, codex=SAY, agy=SAY)
        g = self.mk(cap=3)
        g.user_says("hi")
        wait(g)
        m = next(m for m in g.msgs if m["from"] == self.p["claude"])
        self.assertEqual(m["meta"]["spent"], 10 + 100 + 100 + 100)
        sp = g.view()["spend"]
        self.assertEqual([sp[c]["spent"] for c in ("claude", "codex", "agy")], [310 * sp["claude"]["calls"], 74 * sp["codex"]["calls"], 35 * sp["agy"]["calls"]])

    def test_lead_does_less(self):
        """Claude 当跟进人:派活那步只读、不上网;亲自干的活有限额,多的改派 Codex;调用次数有上限;额度用完不重试。"""
        J = [{"to": "Claude", "title": f"活{i}", "brief": "写", "need_sources": False} for i in range(3)]
        plan(lead=[{}, {"assignments": J}], long="x")
        g = self.deep(cap=0, gate=False)
        G.update_group(g, {"claude_cap": 4})
        g.user_says("目标")
        wait(g, 30)
        ws = [c for c in calls() if "你的活:" in c["prompt"]]
        mine = [c for c in ws if c["cli"] == "claude"]
        self.assertEqual(len(mine), 1)
        self.assertGreater(len([c for c in ws if c["cli"] == "codex"]), 1)
        self.assertTrue([m for m in g.msgs if "(改派)" in m.get("title", "")])
        self.assertEqual(len([c for c in calls() if c["cli"] == "claude"]), 4)
        self.assertTrue([m for m in g.msgs if "用完了" in m["text"]])
        self.assertIn("最后一次", [c for c in calls() if "看看群主最近说的话" in c["prompt"]][-1]["prompt"])
        for c in calls():
            if c["cli"] == "claude" and c not in mine and "收尾单" not in c["prompt"]:
                self.assertNotIn("--permission-mode", c["args"])
                self.assertEqual(c["args"][c["args"].index("--tools") + 1], G.CLAUDE_LEAN)
        self.assertIn("--permission-mode", mine[0]["args"])  # 真派给它的活还是全部能力
        self.assertTrue(g.view()["brief"])

    def test_deep_context(self):
        g = self.deep()
        a, c = self.p["claude"], self.p["codex"]
        g.post("user", "群主原话")
        old = g.post(c, "早的 " + "甲" * 3000 + " OLDTAIL", kind="work", title="早")
        g.post(a, "裁定一", kind="work")
        new = g.post(c, "新的 " + "乙" * 2000 + " NEWTAIL", kind="work", title="新")
        g.post(a, "裁定二", kind="work")
        last = g.post(c, "最新 " + "丙" * 2000 + " LASTTAIL", kind="work", title="最新")
        lead, w = G.person(a), G.person(self.p["agy"])
        t = G.build_turn(lead, g, "决定下一步")
        self.assertIn("LASTTAIL", t)
        self.assertNotIn("NEWTAIL", t)
        self.assertIn("群主原话", t)
        t = G.build_turn(w, g, "你的活:互审\n挑刺")  # 没点编号:给上一批
        self.assertIn("NEWTAIL", t)
        self.assertNotIn("OLDTAIL", t)
        t = G.build_turn(w, g, f"你的活:互审\n看 #{old['id']}")
        self.assertIn("OLDTAIL", t)
        self.assertNotIn("NEWTAIL", t)
        for _ in range(40):
            g.post(c, "长" * 9000, kind="work", title="很长")
        for p in (lead, w):
            self.assertLess(len(G.build_turn(p, g, "你的活:x" if p is w else "决定")), 45000)

    def test_outputs(self):
        A = [{"to": "Codex", "title": "写", "brief": "写", "need_sources": False, "output": "PPT 文字"}]
        plan(lead=[{"assignments": A}, {"assignments": A}, {"next": "wait", "questions": ["q"], "outputs": [
            {"id": "", "title": "PPT 文字", "summary": "三页", "from_message": 0, "file": "", "attach": ["README.md"], "edits": [{"find": "codex 的方案", "replace": "定稿"}], "final": True},
            {"id": "", "title": "越界", "summary": "", "from_message": 0, "file": "link.txt", "attach": [], "edits": [], "final": True}]}], long="x", work="W")
        g = self.deep(cap=20, gate=False)
        g.user_says("目标")
        wait(g, 30)
        o, = g.view()["outputs"]
        self.assertEqual((o["final"], len(o["vers"]), o["files"]), (True, 2, [str(PROJ / "README.md")]))  # 同样的内容不另存一版;改字才有第 2 版
        self.assertTrue(Path(o["vers"][-1]["file"]).read_text().startswith("定稿"))
        self.assertTrue([m for m in g.msgs if "没登记上" in m["text"]])  # 指到项目外的文件不收
        self.assertTrue([c for c in calls() if "产出(群主看到的成果)" in c["prompt"]])
        self.assertIn("没", " ".join(g.view()["brief"]["unfinished"]) + "没")
        with self.assertRaises(ValueError):
            g.output_op({"title": "x", "file": ".env"}, "user")
        g.output_op({"id": o["id"], "edits": [{"find": "不存在的原文", "replace": ""}], "final": True}, "user")
        self.assertFalse(g.d["outputs"][0]["final"])  # 没改到就不算定稿
        self.assertIn("没找到", g.msgs[-1]["text"])
        self.assertEqual(G.http_post(f"/api/groups/{g.id}/output", {"op": "read", "id": o["id"], "ver": 1})["ver"], 1)
        m = next(m for m in g.msgs if m.get("title") == "写")
        self.assertEqual(g.output_op({"title": "另一份", "from_message": m["id"]}, "user")["by"], self.p["codex"])
        g.drop_output(next(x["id"] for x in g.d["outputs"] if x["title"] == "另一份"))
        g.drop_output(o["id"])
        self.assertEqual(g.d["outputs"], [])

    def test_brief_when_lead_dies(self):
        """跟进人额度用完,也要留下收尾单和已交的产出;模型全失败就由程序写。"""
        A = [{"to": "Codex", "title": "写", "brief": "写", "need_sources": False, "output": "甲"}]
        for fail, by in ((["claude"], "Codex"), (["claude", "codex"], "程序")):
            plan(lead=[{"assignments": A}], long="x", brief={"conclusions": ["结论一"], "decisions": [{"question": "选哪个", "default": "甲"}], "unfinished": []})
            g = self.deep(cap=20, gate=False)
            g.d["deep"] = "go"
            m = g.post(self.p["codex"], "成果", kind="work", title="写")
            g.put_output(self.p["codex"], title="甲", text="成果", src=m["id"])
            g.d["tasks"] = [{"id": "t1", "title": "剩下的", "owner": None, "status": "todo", "result": ""}]
            plan(lead=[{}], long="x", fail=[*fail, "agy"], brief={"conclusions": ["结论一"], "decisions": [], "unfinished": []})
            g.user_says("继续")
            wait(g, 30)
            b = g.view()["brief"]
            self.assertIn("没能接着主导", b["why"])
            self.assertEqual(b["by"], by)
            self.assertIn("结论一" if by == "Codex" else "剩下的", json.dumps(b, ensure_ascii=False))
            self.assertEqual(len(g.d["outputs"]), 1)
            self.assertGreater(g.summary()["out_ts"], 0)

    def test_old_group(self):
        """上一版建的群(没有新字段)照常能用。"""
        g = self.mk(clis=("claude",), tasks=[{"title": "旧任务"}])
        for k in ("minutes", "accept", "lead"):
            g.d.pop(k, None)
        for t in g.d["tasks"]:
            t.pop("log", None)
        g.user_says("hi")
        wait(g)
        v = g.view()
        self.assertEqual((v["minutes"], v["lead_now"]), (10, self.p["claude"]))

    def test_files(self):
        for bad in ("../outside.txt", "link.txt", ".env", "/etc/hostname", "nope.md"):
            with self.assertRaises(ValueError, msg=bad):
                self.mk(files=[bad])
        g = self.mk(clis=("claude",), files=["README.md"])
        g.user_says("hi")
        wait(g)
        self.assertIn("MARK-README", calls()[0]["prompt"])

    def test_access(self):
        g = self.mk()
        g.user_says("hi")
        wait(g)
        by = {c["cli"]: c["args"] for c in calls()}
        c, x = by["claude"], by["codex"]
        self.assertEqual(c[c.index("--permission-mode") + 1], "auto")
        self.assertNotIn("--tools", c)
        self.assertNotIn("--strict-mcp-config", c)
        self.assertIn("Artifact", c)  # 往外发布的不给
        self.assertIn("--no-session-persistence", c)
        self.assertEqual((TMP / "cwd-claude").read_text(), str(PROJ))
        self.assertEqual(x[x.index("-s") + 1], "workspace-write")
        self.assertEqual(x[x.index("-C") + 1], str(PROJ / "groupchat" / "codex"))
        self.assertNotIn("--ignore-user-config", x)
        self.assertEqual(x[x.index("--disable") + 1], "apps")
        self.assertIn("--ephemeral", x)
        self.assertEqual((TMP / "cwd-agy").read_text(), str(PROJ))
        self.assertFalse(any("dangerously" in v or "bypass" in v for a in by.values() for v in a if len(v) < 200))
        ps = [G.save_person({"name": f"收紧{i}{k}", "cli": k, "access": i}) for i in ("read", "chat") for k in ("claude", "codex", "agy")]
        for lv, grp in (("read", ps[:3]), ("chat", ps[3:])):
            (TMP / "calls.jsonl").unlink()
            G.update_group(g, {"members": [p["id"] for p in grp]})
            g.user_says("hi")
            wait(g)
            by = {c["cli"]: c for c in calls()}
            c, x = by["claude"]["args"], by["codex"]["args"]
            self.assertNotIn("--permission-mode", c)
            tools = c[c.index("--tools") + 1]
            self.assertEqual("Read" in tools, lv == "read")
            self.assertNotIn("Write", tools)
            self.assertEqual(x[x.index("-s") + 1], "read-only")
            self.assertEqual("shell_tool" in x, lv == "chat")
            self.assertEqual((TMP / "cwd-agy").read_text() == str(PROJ), lv == "read")
            self.assertEqual("--mcp-config" in c, False)  # 测试里没接记录函数
        # 汇报不给工具
        (TMP / "calls.jsonl").unlink()
        G.update_group(g, {"members": [self.p["claude"]], "reporter": self.p["claude"]})
        g.post(self.p["claude"], "内容")
        G.make_report(g)
        a = calls()[-1]["args"]
        self.assertEqual(a[a.index("--tools") + 1], "")

    def test_changes_and_undo(self):
        d = TMP / "proj-undo"
        d.mkdir()
        (d / "README.md").write_text("原来")
        (d / "keep.md").write_text("别动")
        (d / ".gitignore").write_text("ignored.txt\n")
        (d / "ignored.txt").write_text("忽略")
        plan(edit="改坏了", claude=SAY)
        g = self.mk(clis=("claude",), cap=1, cwd=d)
        g.user_says("改一下")
        wait(g)
        self.assertFalse((d / ".git").exists())
        m = self.ai(g)[0]
        ops = {x["path"]: x["op"] for x in m["meta"]["change"]["files"]}
        self.assertEqual(ops, {"README.md": "M", "groupchat/new.md": "A"})
        self.assertIn("改坏了", G.http_post(f"/api/groups/{g.id}/diff", {"message": m["id"]})["diff"])
        (d / "groupchat/new.md").write_text("群主后来又改过")
        r = G.http_post(f"/api/groups/{g.id}/undo", {"message": m["id"]})
        self.assertEqual((r["done"], r["kept"]), (["README.md"], ["groupchat/new.md"]))
        self.assertEqual((d / "README.md").read_text(), "原来")
        self.assertEqual((d / "groupchat/new.md").read_text(), "群主后来又改过")
        with self.assertRaises(ValueError):
            G.http_post(f"/api/groups/{g.id}/undo", {"message": 1})

    def test_snapshot_real_git(self):
        """项目自己是 git 仓库:快照不碰它的索引和历史。"""
        import subprocess
        d = TMP / "proj-git"
        d.mkdir()

        def git(*a):
            return subprocess.run(["git", "-c", "user.name=a", "-c", "user.email=a@b", *a], cwd=d, capture_output=True, text=True, check=True).stdout
        git("init", "-q")
        (d / "a.txt").write_text("1")
        git("add", "a.txt")
        git("commit", "-qm", "x")
        (d / "a.txt").write_text("2")
        (d / "文 件.txt").write_text("未跟踪")
        before = (git("status", "--porcelain"), git("rev-parse", "HEAD"), git("for-each-ref"))
        a = G.snapshot(str(d))
        (d / "a.txt").write_text("3")
        (d / "文 件.txt").unlink()
        b = G.snapshot(str(d))
        self.assertEqual({x["path"]: x["op"] for x in G.changed_files(str(d), a, b)}, {"a.txt": "M", "文 件.txt": "D"})
        (d / "a.txt").write_text("2")
        (d / "文 件.txt").write_text("未跟踪")
        self.assertEqual((git("status", "--porcelain"), git("rev-parse", "HEAD"), git("for-each-ref")), before)

    def test_agy_lookup(self):
        old, G._records = G._records, lambda op, a, root: "记录正文REC-9"
        try:
            plan(agy={"action": "say", "messages": ["看完了"], "lookup": [{"op": "read_record", "kind": "sessions", "id": "x", "query": "", "start": 0}]})
            g = self.mk(clis=("agy",), cap=1)
            g.user_says("hi")
            wait(g)
            c = [x for x in calls() if x["cli"] == "agy"]
            self.assertEqual(len(c), 4)  # 最多查三轮
            self.assertIn("REC-9", c[1]["prompt"])
            self.assertEqual(self.ai(g)[0]["text"], "看完了")
            self.assertEqual(self.ai(g)[0]["meta"]["reads"], 3)
        finally:
            G._records = old

    def test_agy_formats(self):
        sc = G.TURN_SCHEMA
        self.assertEqual(G._pick_json('好的:\n```json\n{"action":"say","messages":["a"]}\n```', sc)["messages"], ["a"])
        self.assertEqual(G._pick_json('{"action":"pass"}', sc)["tasks"], [])
        self.assertIsNone(G._pick_json("没有 JSON", sc))
        self.assertIsNone(G._pick_json('{"x":1}', sc))

    def test_consensus(self):
        A = [{"to": "Codex", "title": "t", "brief": "写", "need_sources": False}]
        plan(lead=[{"consensus": "共识CCC"}, {"assignments": A}, {"next": "deliver"}], long="x")
        g = self.deep(cap=20, gate=False)
        g.user_says("目标")
        wait(g, 30)
        self.assertEqual(g.view()["consensus"], "共识CCC")
        self.assertIn("共识CCC", next(c for c in calls() if "你的活:" in c["prompt"])["prompt"])

    def test_report(self):
        u = "https://b.com/y"
        plan(codex={"action": "say", "messages": [f"见 {u}"]}, report=f"结论见 {u}")
        g = self.mk(clis=("codex", "agy"), cap=1)
        g.user_says("hi")
        wait(g)
        m = G.make_report(g)
        self.assertEqual((m["from"], m["kind"]), (self.p["agy"], "report"))
        self.assertIn("没有成员打开过", m["text"])
        plan(fail=["agy"], report="备用")
        g.user_says("再来")
        wait(g)
        m = G.make_report(g)
        self.assertEqual(m["from"], self.p["codex"])
        self.assertIn("由 Codex 代写", m["text"])
        self.assertFalse(any(call["cli"] == "claude" for call in calls()))

    def test_nested_json(self):
        plan(report=json.dumps({"report": "里面的正文"}), codex={"action": "say", "messages": [json.dumps({"action": "say", "messages": ["真话"]})]})
        g = self.mk(clis=("codex", "agy"), cap=1)
        g.user_says("hi")
        wait(g)
        self.assertEqual(self.ai(g)[0]["text"], "真话")
        self.assertEqual(G.make_report(g)["text"], "里面的正文")

    def test_drafts_need_approval(self):
        plan(draft={"name": "新群", "goal": "目标", "members": ["Claude"], "new_people": [{"name": "质疑者", "cli": "codex", "persona": "爱挑刺"}],
                    "tasks": [{"title": "任务一", "owner": "质疑者"}]})
        n, gn = len(G.people()), len(G.all_groups())
        d = G.start_draft({"kind": "group", "cwd": str(PROJ), "hint": "搞个群"})
        for _ in range(100):
            x = next(x for x in G.drafts() if x["id"] == d["id"])
            if x["status"] != "running":
                break
            time.sleep(0.05)
        self.assertEqual(x["status"], "ready")
        self.assertEqual((len(G.people()), len(G.all_groups())), (n, gn))  # 没确认前什么都没变
        body = x["body"]
        body["name"] = "改过的名字"
        out = G.accept_draft(d["id"], body)
        g = G.group(out["group"])
        self.assertEqual(g.d["name"], "改过的名字")
        self.assertEqual(len(g.d["members"]), 2)
        self.assertEqual(G.person(g.d["tasks"][0]["owner"])["name"], "质疑者")
        with self.assertRaises(ValueError):
            G.accept_draft(d["id"], body)

    def test_qq(self):
        sent, said = [], []
        G._qq["send"] = lambda o, i, ts, t: sent.append(t)
        g = self.mk("鸟声群", cap=2)
        plan(claude=SAY, codex=SAY, agy=SAY, route={"action": "send", "group": g.id, "reply": ""}, report="报告")
        self.assertTrue(G.qq_hint("让鸟声群查一下"))
        self.assertFalse(G.qq_hint("今天天气"))
        self.assertTrue(G.qq_command("让鸟声群再查 WABAD 的许可", "o", "m", time.time(), said.append))
        wait(g)
        for _ in range(100):
            if sent:
                break
            time.sleep(0.05)
        self.assertEqual(next(m for m in g.msgs if m["from"] == "user")["text"], "让鸟声群再查 WABAD 的许可")  # 原话
        self.assertIn("已传达", said[0])
        self.assertIn("【Gemini 汇报 · 鸟声群】\n报告", sent[0])
        router = next(c for c in calls() if "传话员" in c["prompt"])
        self.assertEqual(router["args"][router["args"].index("--tools") + 1], "")  # 传话不给工具
        self.assertNotIn("你好", router["prompt"])  # 群里的内容不给传话员看
        plan(route={"action": "none", "group": "", "reply": ""})
        self.assertFalse(G.qq_command("鸟声群是什么", "o", "m", time.time(), said.append))

    def test_qq_pending(self):
        g = self.mk("补发群", cap=1)
        g.post(self.p["claude"], "内容")

        def boom(*a):
            raise RuntimeError("超过 60 分钟")
        G._qq["send"] = boom
        G.report_to_qq(g, {"openid": "o", "id": "m", "ts": 0})
        sent = []
        G._qq["send"] = lambda o, i, ts, t: sent.append(t)
        G.qq_flush("o", "m2", time.time())
        self.assertIn("补发", sent[0])
        G.qq_flush("o", "m3", time.time())
        self.assertEqual(len(sent), 1)

    def test_qqbot_passthrough(self):
        """群指令不进 cc 会话;普通消息照常进。"""
        ran = []
        old = (qqbot.load_config, qqbot._note_last, qqbot._run_cc, qqbot.load_state, qqbot._reply_all)
        try:
            qqbot.load_config = lambda: {"allow_from": ["o"]}
            qqbot._note_last = lambda *a: None
            qqbot.load_state = lambda: {}
            qqbot._reply_all = lambda *a, **k: None
            qqbot._run_cc = lambda o, m, t, c, r: ran.append(t)
            qqbot._hooks["group"] = G
            self.mk("传话群")
            plan(route={"action": "list", "group": "", "reply": ""})
            qqbot.handle_message({"author": {"user_openid": "o"}, "content": "/g", "id": "1"})
            qqbot.handle_message({"author": {"user_openid": "o"}, "content": "传话群有哪些", "id": "2"})
            self.assertEqual(ran, [])
            qqbot.handle_message({"author": {"user_openid": "o"}, "content": "今天天气", "id": "3"})
            self.assertEqual(ran, ["今天天气"])
            qqbot.handle_message({"author": {"user_openid": "x"}, "content": "/g", "id": "4"})  # 没授权的人
            self.assertEqual(len(ran), 1)
        finally:
            qqbot.load_config, qqbot._note_last, qqbot._run_cc, qqbot.load_state, qqbot._reply_all = old
            qqbot._hooks["group"] = None

    def test_reload_and_delete(self):
        plan(claude=SAY)
        g = self.mk("持久群", ("claude",), cap=1)
        g.user_says("hi")
        wait(g)
        n = len(g.msgs)
        G._groups.clear()
        G._loaded = False
        g2 = G.group(g.id)
        self.assertEqual(len(g2.msgs), n)
        before = len(calls())
        g2.user_says("重启后")
        wait(g2)
        self.assertEqual(len(calls()) - before, 1)
        G.delete_group(g2)
        with self.assertRaises(ValueError):
            G.group(g.id)
        self.assertTrue(list((G.DATA / ".trash").glob(g.id + "*")))

    def test_person_rules(self):
        with self.assertRaises(ValueError):
            G.save_person({"name": "Claude", "cli": "codex"})
        with self.assertRaises(ValueError):
            G.save_person({"name": "x", "cli": "codex", "model": "--dangerously"})
        g = self.mk(clis=("claude",))
        with self.assertRaises(ValueError):
            G.delete_person(self.p["claude"])
        p = G.save_person({"name": "临时", "cli": "agy", "persona": "PERSONA-X"})
        G.update_group(g, {"members": [p["id"]]})
        g.user_says("hi")
        wait(g)
        self.assertIn("PERSONA-X", calls()[-1]["prompt"])


if __name__ == "__main__":
    unittest.main()
