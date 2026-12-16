import base64
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# 延迟到 setUpClass 再导入项目模块，避免在 unittest discover 加载 test_groups.py 前提前固化 term/groups 的环境变量。
ccnb = codex_accounts = quota = term = None


def make_jwt(claims):
    hdr = base64.urlsafe_b64encode(json.dumps({"alg": "RS256", "typ": "JWT"}).encode()).rstrip(b"=").decode()
    body = base64.urlsafe_b64encode(json.dumps(claims).encode()).rstrip(b"=").decode()
    return f"{hdr}.{body}.fakesig"


def make_oauth_auth(
    email,
    user_id,
    account_id,
    plan="plus",
    refresh_token="rt-initial",
    access_token=None,
    last_refresh="2026-12-10T10:00:00Z",
    iat=1765360800,
):
    id_tok = make_jwt({
        "email": email,
        "name": email.split("@")[0],
        "sub": user_id,
        "iat": iat,
        "https://api.openai.com/auth": {
            "chatgpt_user_id": user_id,
            "chatgpt_account_id": account_id,
            "chatgpt_plan_type": plan,
        },
    })
    acc_tok = access_token or make_jwt({"sub": user_id, "iat": iat})
    return {
        "auth_mode": "chatgpt",
        "OPENAI_API_KEY": None,
        "tokens": {
            "id_token": id_tok,
            "access_token": acc_tok,
            "refresh_token": refresh_token,
            "account_id": account_id,
        },
        "last_refresh": last_refresh,
    }


def write_json(path: Path, data: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")


class CodexAccountsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global ccnb, codex_accounts, quota, term
        import ccnb as _ccnb
        import codex_accounts as _codex_accounts
        import quota as _quota
        import term as _term
        ccnb, codex_accounts, quota, term = _ccnb, _codex_accounts, _quota, _term

    def setUp(self):
        self.td = tempfile.TemporaryDirectory(prefix="ccnb-test-cx-")
        self.root = Path(self.td.name)
        self.codex_home = self.root / "codex-home"
        self.codex_home.mkdir()
        self.store_dir = self.root / "store"
        self.quota_file = self.root / "quota.json"

        self.patches = [
            mock.patch.object(codex_accounts, "CODEX_HOME", self.codex_home),
            mock.patch.object(codex_accounts, "STORE_DIR", self.store_dir),
            mock.patch.object(codex_accounts, "_notify_cb", None),
            mock.patch.object(codex_accounts, "_login_job", None),
            mock.patch.object(quota, "FILE", self.quota_file),
            mock.patch.object(quota, "_state", None),
            mock.patch.object(quota, "_codex_accounts", None),
            mock.patch.object(quota, "_busy", set()),
            mock.patch.object(quota, "_no_auto", set()),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        codex_accounts.cancel_login()
        for p in reversed(self.patches):
            p.stop()
        self.td.cleanup()

    def test_store_mode_check_is_strict_and_readonly(self):
        # 没 config.toml 时默认 file
        self.assertTrue(codex_accounts.check_store()["ok"])

        cfg = self.codex_home / "config.toml"
        # 子表里的同名键不影响顶层
        cfg.write_text('model = "gpt-6"\n[other]\ncli_auth_credentials_store = "keyring"\n', encoding="utf-8")
        self.assertTrue(codex_accounts.check_store()["ok"])

        for bad in ("keyring", "auto", "ephemeral"):
            raw = f'cli_auth_credentials_store = "{bad}"\nmodel = "gpt-6"\n'
            cfg.write_text(raw, encoding="utf-8")
            res = codex_accounts.check_store()
            self.assertFalse(res["ok"])
            self.assertEqual(res["mode"], bad)
            write_json(self.codex_home / "auth.json", make_oauth_auth("a@example.com", "u1", "acct1"))
            with self.assertRaises(ValueError):
                codex_accounts.save_current()
            # 确认绝未改写 config.toml
            self.assertEqual(cfg.read_text(encoding="utf-8"), raw)

    def test_identity_distinguishes_workspaces_and_hides_api_key(self):
        a1 = make_oauth_auth("same@example.com", "user-1", "acct-work", plan="team")
        a2 = make_oauth_auth("same@example.com", "user-1", "acct-personal", plan="plus")
        p1 = codex_accounts.parse_auth(a1)
        p2 = codex_accounts.parse_auth(a2)
        self.assertNotEqual(p1["id"], p2["id"])
        self.assertEqual(p1["email"], p2["email"])

        secret_key = "sk-proj-SUPERSECRETVALUE9876"
        ak = {"auth_mode": "apikey", "OPENAI_API_KEY": secret_key, "tokens": None}
        pk = codex_accounts.parse_auth(ak)
        self.assertEqual(pk["auth_mode"], "apikey")
        self.assertIn("9876", pk["default_label"])
        self.assertNotIn("SUPERSECRET", json.dumps(pk))

    def test_switch_syncs_rotated_token_auto_backups_and_sets_0600(self):
        acc_a = make_oauth_auth("a@example.com", "u-a", "acct-a", refresh_token="rt-a-v1", last_refresh="2026-12-10T10:00:00Z")
        acc_b = make_oauth_auth("b@example.com", "u-b", "acct-b", refresh_token="rt-b-v1", last_refresh="2026-12-10T10:00:00Z")

        # 先保存 B
        write_json(self.codex_home / "auth.json", acc_b)
        saved_b = codex_accounts.save_current("工作号")
        # 然后把 live 换成未保存的 A
        write_json(self.codex_home / "auth.json", acc_a)

        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=[]):
            res = codex_accounts.switch_account(saved_b["id"], terms=[])
        self.assertTrue(res["switched"])
        self.assertEqual(res["account"]["id"], saved_b["id"])
        self.assertEqual(res["auto_backed_up"], "a@example.com")

        # 检查权限：store 0700，auth.json 0600，snapshot 0600
        self.assertEqual(stat.S_IMODE(self.store_dir.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((self.codex_home / "auth.json").stat().st_mode), 0o600)
        snap_b = self.store_dir / "snapshots" / f"{saved_b['id']}.auth.json"
        self.assertEqual(stat.S_IMODE(snap_b.stat().st_mode), 0o600)

        # 模拟 Codex 在使用 B 时轮换了 refresh_token
        acc_b_rotated = make_oauth_auth(
            "b@example.com", "u-b", "acct-b",
            refresh_token="rt-b-v2-ROTATED",
            last_refresh="2026-12-11T12:00:00Z",
            iat=1765454400,
        )
        write_json(self.codex_home / "auth.json", acc_b_rotated)

        # 切回自动备份下来的 A
        acc_a_id = codex_accounts.parse_auth(acc_a)["id"]
        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=[]):
            res2 = codex_accounts.switch_account(acc_a_id, terms=[])
        self.assertTrue(res2["switched"])
        self.assertEqual(json.loads((self.codex_home / "auth.json").read_text())["tokens"]["refresh_token"], "rt-a-v1")
        # 确认 B 的存档已同步成最新的 rt-b-v2-ROTATED
        self.assertEqual(json.loads(snap_b.read_text())["tokens"]["refresh_token"], "rt-b-v2-ROTATED")

        # 若存档比 live 更新，sync 不会用旧 live 覆盖新存档
        with codex_accounts._exclusive_lock():
            idx = codex_accounts._load_index_locked()
            acc_a_newer = make_oauth_auth("a@example.com", "u-a", "acct-a", refresh_token="rt-a-v9", last_refresh="2026-12-14T00:00:00Z", iat=1765670400)
            codex_accounts._upsert_snapshot_locked(idx, acc_a_newer, only_if_newer=False)
            codex_accounts._sync_live_locked(idx, auto_save=False)
        snap_a = self.store_dir / "snapshots" / f"{acc_a_id}.auth.json"
        self.assertEqual(json.loads(snap_a.read_text())["tokens"]["refresh_token"], "rt-a-v9")

    def test_refuses_symlink_auth_json(self):
        acc_a = make_oauth_auth("a@example.com", "u-a", "acct-a")
        acc_b = make_oauth_auth("b@example.com", "u-b", "acct-b")
        write_json(self.codex_home / "auth.json", acc_b)
        saved_b = codex_accounts.save_current("B")

        outside = self.root / "real-target.json"
        write_json(outside, acc_a)
        (self.codex_home / "auth.json").unlink()
        (self.codex_home / "auth.json").symlink_to(outside)

        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=[]):
            with self.assertRaises(RuntimeError):
                codex_accounts.switch_account(saved_b["id"], terms=[])
        self.assertEqual(json.loads(outside.read_text())["tokens"]["account_id"], "acct-a")

    def test_process_blocking_stop_notebook_terms_and_daemon_restart(self):
        acc_a = make_oauth_auth("a@example.com", "u-a", "acct-a", refresh_token="rt-a-1")
        acc_b = make_oauth_auth("b@example.com", "u-b", "acct-b", refresh_token="rt-b-1")
        write_json(self.codex_home / "auth.json", acc_b)
        saved_b = codex_accounts.save_current("B")
        write_json(self.codex_home / "auth.json", acc_a)
        codex_accounts.save_current("A")

        # 1. 外部进程：即使 stop_notebook_terms=True 也必须拦截
        ext_proc = [{"pid": 55555, "comm": "codex", "argv": ["codex"], "cmd": "codex", "is_daemon": False, "open_rollouts": []}]
        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=ext_proc):
            with self.assertRaises(codex_accounts.SwitchBlockedError) as ctx:
                codex_accounts.switch_account(saved_b["id"], stop_notebook_terms=True, terms=[])
        self.assertFalse(ctx.exception.can_stop_notebook)
        self.assertEqual(json.loads((self.codex_home / "auth.json").read_text())["tokens"]["account_id"], "acct-a")

        # 2. 有 open_rollouts 的 app-server 也视为外部进程拦截
        busy_daemon = [{"pid": 55556, "comm": "codex", "argv": ["codex", "app-server", "daemon"], "cmd": "codex app-server daemon",
                        "is_daemon": True, "open_rollouts": ["11111111-1111-1111-1111-111111111111"]}]
        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=busy_daemon):
            with self.assertRaises(codex_accounts.SwitchBlockedError) as ctx:
                codex_accounts.switch_account(saved_b["id"], stop_notebook_terms=True, terms=[])
        self.assertFalse(ctx.exception.can_stop_notebook)

        # 3. 群聊 Codex 任务拦截
        grp_proc = [{"pid": 66666, "comm": "codex", "argv": ["codex", "exec"], "cmd": "codex exec", "is_daemon": False, "open_rollouts": []}]
        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=grp_proc):
            with self.assertRaises(codex_accounts.SwitchBlockedError) as ctx:
                codex_accounts.switch_account(saved_b["id"], stop_notebook_terms=True, terms=[], group_pids={66666})
        self.assertFalse(ctx.exception.can_stop_notebook)
        self.assertEqual(len(ctx.exception.processes["group_runs"]), 1)

        # 4. 仅 Notebook tmux 终端 + 空闲 daemon：默认拦截(can_stop_notebook=True)；允许结束终端后成功切号并重启 daemon
        nb_terms = [{"name": "proj-120000", "cli": "codex", "pid": 77777, "sid": "sid-1", "title": "修 bug", "cwd": "/tmp"}]
        nb_and_daemon = [
            {"pid": 77777, "comm": "codex", "argv": ["codex", "--no-daemon"], "cmd": "codex --no-daemon", "is_daemon": False, "open_rollouts": []},
            {"pid": 88888, "comm": "codex", "argv": ["codex", "app-server", "daemon"], "cmd": "codex app-server daemon", "is_daemon": True, "open_rollouts": []},
        ]
        only_daemon = [nb_and_daemon[1]]

        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=nb_and_daemon):
            with self.assertRaises(codex_accounts.SwitchBlockedError) as ctx:
                codex_accounts.switch_account(saved_b["id"], stop_notebook_terms=False, terms=nb_terms)
        self.assertTrue(ctx.exception.can_stop_notebook)
        self.assertEqual(ctx.exception.processes["notebook_terms"][0]["title"], "修 bug")

        killed = []

        def fake_kill(name):
            killed.append(name)
            # 模拟终端关闭前刚刷新了 A 的 token
            write_json(self.codex_home / "auth.json", make_oauth_auth("a@example.com", "u-a", "acct-a", refresh_token="rt-a-flushed", last_refresh="2026-12-12T00:00:00Z"))

        scan_calls = [0]

        def fake_scan(_home):
            scan_calls[0] += 1
            return nb_and_daemon if scan_calls[0] == 1 else only_daemon

        with mock.patch.object(codex_accounts, "_scan_system_codex_procs", side_effect=fake_scan), \
             mock.patch.object(term, "kill_session", side_effect=fake_kill), \
             mock.patch.object(term, "list_sessions", return_value=[]), \
             mock.patch.object(codex_accounts, "_pid_alive", return_value=False), \
             mock.patch.object(codex_accounts, "_restart_daemon", return_value=(True, None)) as m_restart:
            res = codex_accounts.switch_account(saved_b["id"], stop_notebook_terms=True, terms=nb_terms)

        self.assertTrue(res["switched"])
        self.assertEqual(killed, ["proj-120000"])
        self.assertTrue(res["daemon_restarted"])
        m_restart.assert_called_once()
        self.assertEqual(json.loads((self.codex_home / "auth.json").read_text())["tokens"]["account_id"], "acct-b")
        # 确认关闭终端前刷新的 token 也被同步回 A 的快照了
        acc_a_id = codex_accounts.parse_auth(acc_a)["id"]
        snap_a = self.store_dir / "snapshots" / f"{acc_a_id}.auth.json"
        self.assertEqual(json.loads(snap_a.read_text())["tokens"]["refresh_token"], "rt-a-flushed")

    def test_isolated_device_auth_login_and_cancel(self):
        live_auth = make_oauth_auth("live@example.com", "u-live", "acct-live", refresh_token="rt-live")
        write_json(self.codex_home / "auth.json", live_auth)

        new_auth = make_oauth_auth("new@example.com", "u-new", "acct-new", plan="pro", refresh_token="rt-new")
        gate = self.root / "gate"
        fake_bin = self.root / "fake-codex"
        fake_bin.write_text(
            f"""#!{sys.executable}
import json, os, sys, time
from pathlib import Path
home = Path(os.environ["CODEX_HOME"])
assert home.resolve() != Path({str(self.codex_home)!r}).resolve()
assert 'cli_auth_credentials_store = "file"' in (home / "config.toml").read_text()
sys.stdout.write("Welcome to Codex [v\\x1b[90m0.177.4\\x1b[0m]\\n")
sys.stdout.write("1. Open this link\\n   \\x1b[94mhttps://auth.openai.com/codex/device\\x1b[0m\\n")
sys.stdout.write("2. Enter this one-time code \\x1b[90m(expires in 15 minutes)\\x1b[0m\\n   \\x1b[94mWXYZ-98765\\x1b[0m\\n")
sys.stdout.flush()
while not Path({str(gate)!r}).exists():
    time.sleep(0.05)
(home / "auth.json").write_text(json.dumps({repr(new_auth)}))
sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(fake_bin, 0o755)

        with mock.patch.object(codex_accounts, "CODEX_BIN", str(fake_bin)):
            codex_accounts.start_login(label="备用号")
            deadline = time.monotonic() + 5
            st = None
            while time.monotonic() < deadline:
                st = codex_accounts.login_status()
                if st and st["status"] == "waiting":
                    break
                time.sleep(0.05)
            self.assertIsNotNone(st)
            self.assertEqual(st["status"], "waiting")
            self.assertEqual(st["url"], "https://auth.openai.com/codex/device")
            self.assertEqual(st["code"], "WXYZ-98765")
            # 放行完成登录
            gate.write_text("go")
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                st = codex_accounts.login_status()
                if st and st["status"] == "done":
                    break
                time.sleep(0.05)
            self.assertEqual(st["status"], "done")
            self.assertEqual(st["account"]["label"], "备用号")
            self.assertEqual(st["account"]["email"], "new@example.com")
            self.assertFalse(st["account"]["active"])
            # live 登录绝对没被动过
            self.assertEqual(json.loads((self.codex_home / "auth.json").read_text())["tokens"]["account_id"], "acct-live")
            # 临时目录已清理
            self.assertEqual(list(self.store_dir.glob(".login-*")), [])

            # 测试取消登录也会清理临时目录
            gate.unlink()
            codex_accounts.start_login(label="取消测试")
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                st = codex_accounts.login_status()
                if st and st["status"] == "waiting":
                    break
                time.sleep(0.05)
            codex_accounts.cancel_login()
            time.sleep(0.2)
            self.assertIsNone(codex_accounts.login_status())
            self.assertEqual(list(self.store_dir.glob(".login-*")), [])

    def test_quota_tracks_per_account_and_detects_external_switch(self):
        acc_a = make_oauth_auth("a@example.com", "u-a", "acct-a")
        acc_b = make_oauth_auth("b@example.com", "u-b", "acct-b")
        write_json(self.codex_home / "auth.json", acc_a)
        saved_a = codex_accounts.save_current("A")
        write_json(self.codex_home / "auth.json", acc_b)
        saved_b = codex_accounts.save_current("B")
        write_json(self.codex_home / "auth.json", acc_a)

        fake_codex = lambda: ([quota._win("5 小时", 25, None)], "plus")
        with mock.patch.dict(quota.FETCH, {"codex": fake_codex}), \
             mock.patch("shutil.which", side_effect=lambda b: "/bin/codex" if b == term.CODEX_BIN else None):
            quota._work(["codex"])
            qmap = quota.codex_account_quotas()
            self.assertIn(saved_a["id"], qmap)
            self.assertEqual(qmap[saved_a["id"]]["windows"][0]["used"], 25.0)

            # 切到 B（不触发后台刷新）：悬浮球槽位不再显示 A 的 25%
            write_json(self.codex_home / "auth.json", acc_b)
            quota.on_codex_switched(saved_b["id"], refresh=False)
            res = quota.get()
            cx = next(x for x in res["agents"] if x["id"] == "codex")
            self.assertEqual(cx["account"]["id"], saved_b["id"])
            self.assertEqual(cx["windows"], [])

            # 模拟外部 CLI 直接改回 A：quota.get() 自动切回 A 的缓存
            write_json(self.codex_home / "auth.json", acc_a)
            res2 = quota.get()
            cx2 = next(x for x in res2["agents"] if x["id"] == "codex")
            self.assertEqual(cx2["account"]["id"], saved_a["id"])
            self.assertEqual(cx2["windows"][0]["used"], 25.0)

            quota.forget_codex_account(saved_a["id"])
            self.assertNotIn(saved_a["id"], quota.codex_account_quotas())

    def test_http_api_and_no_secret_leak(self):
        secret_rt_a = "RT_SECRET_ALPHA_NEVER_EXPOSE"
        secret_rt_b = "RT_SECRET_BETA_NEVER_EXPOSE"
        acc_a = make_oauth_auth("a@example.com", "u-a", "acct-a", refresh_token=secret_rt_a)
        acc_b = make_oauth_auth("b@example.com", "u-b", "acct-b", refresh_token=secret_rt_b)
        write_json(self.codex_home / "auth.json", acc_b)
        saved_b = codex_accounts.save_current("账号B")
        write_json(self.codex_home / "auth.json", acc_a)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), ccnb.Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        base = f"http://127.0.0.1:{port}"

        def req(method, path, body=None):
            data = json.dumps(body).encode() if body is not None else None
            headers = {"Origin": base}
            if data is not None:
                headers["Content-Type"] = "application/json"
            r = Request(base + path, data=data, headers=headers, method=method)
            try:
                with urlopen(r, timeout=5) as resp:
                    raw = resp.read().decode("utf-8")
                    self.assertNotIn(secret_rt_a, raw)
                    self.assertNotIn(secret_rt_b, raw)
                    return resp.status, json.loads(raw)
            except HTTPError as e:
                try:
                    raw = e.read().decode("utf-8")
                finally:
                    e.close()
                self.assertNotIn(secret_rt_a, raw)
                self.assertNotIn(secret_rt_b, raw)
                return e.code, json.loads(raw)

        try:
            with mock.patch.object(ccnb, "_codex_terms", return_value=[]), \
                 mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=[]), \
                 mock.patch.object(quota, "on_codex_switched") as m_qsw:
                code, st = req("GET", "/api/codex/accounts")
                self.assertEqual(code, 200)
                self.assertFalse(st["active_saved"])

                code, sv = req("POST", "/api/codex/accounts/save", {"label": "账号A"})
                self.assertEqual(code, 200)
                acc_a_id = sv["account"]["id"]
                self.assertEqual(sv["account"]["label"], "账号A")

                code, rn = req("POST", "/api/codex/accounts/rename", {"id": acc_a_id, "label": "主力号"})
                self.assertEqual(code, 200)
                self.assertEqual(rn["account"]["label"], "主力号")

                # 模拟存在 Notebook Codex 终端 → 返回 409 + can_stop_notebook=True
                fake_terms = [{"name": "demo-1", "cli": "codex", "pid": 99991, "sid": "s1", "title": "测试会话", "cwd": "/tmp"}]
                fake_procs = [{"pid": 99991, "comm": "codex", "argv": ["codex"], "cmd": "codex", "is_daemon": False, "open_rollouts": []}]
                with mock.patch.object(ccnb, "_codex_terms", return_value=fake_terms), \
                     mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=fake_procs):
                    code, blk = req("POST", "/api/codex/accounts/switch", {"id": saved_b["id"]})
                self.assertEqual(code, 409)
                self.assertTrue(blk["blocked"])
                self.assertTrue(blk["can_stop_notebook"])

                # 无阻拦时成功切换
                code, sw = req("POST", "/api/codex/accounts/switch", {"id": saved_b["id"]})
                self.assertEqual(code, 200)
                self.assertTrue(sw["switched"])
                m_qsw.assert_called_once_with(saved_b["id"], refresh=True)

                # 删除非活跃存档
                code, dl = req("POST", "/api/codex/accounts/delete", {"id": acc_a_id})
                self.assertEqual(code, 200)
                self.assertEqual(dl["deleted"], acc_a_id)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_cli_resolve_and_commands(self):
        acc_a = make_oauth_auth("work@example.com", "u-w", "acct-w", plan="team")
        acc_b = make_oauth_auth("home@example.com", "u-h", "acct-h", plan="plus")
        write_json(self.codex_home / "auth.json", acc_a)
        a = codex_accounts.save_current("工作")
        write_json(self.codex_home / "auth.json", acc_b)
        b = codex_accounts.save_current("个人")

        self.assertEqual(codex_accounts.resolve_account("工作")["id"], a["id"])
        self.assertEqual(codex_accounts.resolve_account("work@example.com")["id"], a["id"])
        self.assertEqual(codex_accounts.resolve_account(b["id"][:6])["id"], b["id"])

        with mock.patch.object(ccnb, "_codex_terms", return_value=[]), \
             mock.patch.object(codex_accounts, "_scan_system_codex_procs", return_value=[]), \
             mock.patch.object(quota, "on_codex_switched"):
            ns = mock.Mock(action="use", target="工作", stop_terms=False, no_daemon_restart=True)
            ccnb.cmd_codex(ns)
        self.assertEqual(json.loads((self.codex_home / "auth.json").read_text())["tokens"]["account_id"], "acct-w")


if __name__ == "__main__":
    unittest.main()
