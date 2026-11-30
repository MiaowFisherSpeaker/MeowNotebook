"""群聊的测试:命令行用假的代替,不耗额度。运行:python3 -m unittest tests.test_groups -v"""
import json
import os
import stat
import sys
import tempfile
import time
import unittest
from pathlib import Path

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
full = prompt + (a[a.index("--system-prompt") + 1] if "--system-prompt" in a else "")
d = os.environ["FAKE_DIR"]
open(os.path.join(d, "calls.jsonl"), "a").write(json.dumps({"cli": cli, "args": a, "prompt": full}) + "\n")
plan = json.load(open(os.path.join(d, "plan.json")))
if cli == "claude" and plan.get("rec") and "CCNB_REC" in os.environ:
    open(os.path.join(d, "rec.txt"), "w").write(os.environ["CCNB_REC"])
    open(os.path.join(d, "mcp.json"), "w").write(open(a[a.index("--mcp-config") + 1]).read())
if plan.get("sleep"): time.sleep(plan["sleep"])
if cli in plan.get("fail", []): sys.stderr.write("boom"); sys.exit(1)
if "主导这次攻坚" in full and "决定下一步" in full and "lead" in plan:
    n = sum("主导这次攻坚" in json.loads(x)["prompt"] and ("看看群主最近说的话" in json.loads(x)["prompt"] or "这是第一步" in json.loads(x)["prompt"]) for x in open(os.path.join(d, "calls.jsonl")))
    out = dict({"content": "判断", "next": "assign", "assignments": [], "questions": [], "tasks": [], "remember": []}, **plan["lead"][min(n, len(plan["lead"])) - 1])
elif "这一步你是审稿人" in full: out = {"problems": plan.get("problems", [])}
elif "最终交付报告" in full: out = {"title": "标题", "report": plan["long"] + (" 改过" if "审稿意见" in full else "")}
elif "你的活:" in full: out = {"content": cli + " 的方案 " + plan.get("work", ""), "tasks": [], "remember": []}
elif '"report"' in full and "替群聊" in full: out = {"report": plan.get("report", "汇报正文")}
elif "传话员" in full: out = plan["route"]
elif "起草" in full: out = plan["draft"]
else: out = dict({"action": "pass", "messages": [], "reply_to": 0, "remember": [], "tasks": []}, **plan.get(cli, {}))
if cli == "claude":
    for u in plan.get("open", []):
        print(json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t" + u, "name": "WebFetch", "input": {"url": u}}]}}))
        print(json.dumps({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "t" + u, "is_error": u in plan.get("open_fail", [])}]}}))
    print(json.dumps({"type": "result", "is_error": False, "structured_output": out}))
elif cli == "codex":
    for u in plan.get("open", []):
        print(json.dumps({"type": "item.completed", "item": {"type": "web_search", "action": {"type": "open_page", "url": u}}}))
    print(json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": json.dumps(out)}}))
else:
    print(json.dumps({"status": "SUCCESS", "response": json.dumps(out), "structured_output": out}))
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
            self.assertFalse(ask("tainted")["tainted"])
            r = ask("read_record", kind="sessions", id="x")["text"]
            self.assertNotIn("hunter22", r)
            self.assertNotIn("sk-abc", r)
            self.assertTrue(ask("tainted")["tainted"])  # 读过就锁网页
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
                ask("tainted")
            for c in calls():
                self.assertEqual("--mcp-config" in c["args"], c["cli"] == "claude" and "list_records" in c["prompt"])
            self.assertFalse(any("list_records" in c["prompt"] for c in calls() if c["cli"] != "claude"))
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

    def test_deep_flow(self):
        A = [{"to": n, "title": "方案" + n, "brief": "写", "need_sources": True} for n in ("Codex", "@gemini", "Claude", "不存在")]
        plan(lead=[{"content": "交底", "assignments": A, "questions": ["问一"]}, {"assignments": A}, {"assignments": A[:1]},
                   {"next": "deliver", "content": "提纲OUTLINE"}], long="长报告 https://x.com/a", problems=["夸大"], work="UNIQ")
        g = self.deep(cap=20)
        g.user_says("目标")
        wait(g)
        self.assertEqual(g.view()["deep"], "await")  # 先给群主过目
        self.assertEqual(len(calls()), 1)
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
        self.assertTrue(all(m["meta"]["nosrc"] for m in g.msgs if m.get("title", "").startswith("方案")))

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

    def test_no_dangerous_flags(self):
        g = self.mk()
        g.user_says("hi")
        wait(g)
        by = {c["cli"]: c["args"] for c in calls()}
        self.assertEqual(by["claude"][by["claude"].index("--tools") + 1], "WebSearch,WebFetch")
        self.assertIn("--no-session-persistence", by["claude"])
        self.assertIn("read-only", by["codex"])
        self.assertIn("--ephemeral", by["codex"])
        self.assertFalse(any("dangerously" in x for a in by.values() for x in a))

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
        self.assertIn("由 Claude 代写", m["text"])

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
