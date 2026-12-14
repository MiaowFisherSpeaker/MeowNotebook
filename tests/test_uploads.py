import base64
import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

import ccnb
import uploads


class UploadTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.project = root / "project"
        self.worktree = root / "worktree"
        self.project.mkdir()
        self.worktree.mkdir()
        self.storage = uploads.Uploads(root / "staging")
        self.server = ccnb.ThreadingHTTPServer(("127.0.0.1", 0), ccnb.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        patcher = patch.multiple(ccnb, UPLOADS=self.storage,
                                 upload_root=lambda sid: self.project if sid == "project" else self.worktree,
                                 dsh_row=lambda sid: {"cwd": str(self.worktree)} if sid == "dsh" else None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def request(self, path, content=b"", method="POST"):
        port = self.server.server_port
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            target = path if path.startswith("/") else "/api/sessions/" + path
            conn.request(method, target, content, {"Origin": f"http://127.0.0.1:{port}"})
            response = conn.getresponse()
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    def stage(self, session, token, name, content, **params):
        return self.request(f"{session}/uploads/{token}?" + urlencode({"name": name, **params}), content)

    def test_chat_attaches_in_actual_worktree_and_queue_gets_a_durable_path(self):
        self.assertEqual(self.request("/api/uploads", method="GET"), (200, {"supported": True}))
        token = "1" * 32
        status, _ = self.stage("worktree", token, "数据.csv", b"test,1\n")
        self.assertEqual(status, 200)
        self.assertFalse((self.worktree / ".meownotebook").exists())
        with patch.object(ccnb, "send_message", return_value={"ok": True, "queued": True}) as send:
            self.assertEqual(self.request("worktree/send-with-files", "{}")[0], 400)
            send.assert_not_called()
            status, result = self.request("worktree/send-with-files", json.dumps({
                "id": "attempt123", "text": "读取", "mode": "queue", "uploads": [token],
            }))
        self.assertEqual(status, 200)
        self.assertTrue(result["queued"])
        durable = self.worktree / ".meownotebook" / "uploads" / token / "数据.csv"
        self.assertEqual(durable.read_bytes(), b"test,1\n")
        self.assertFalse((self.project / ".meownotebook").exists())
        self.assertIn(str(durable), send.call_args.args[1])
        self.assertEqual(send.call_args.args[3], "queue")

    def test_project_commit_avoids_overwrite_and_checks_workspace(self):
        token = "2" * 32
        path = self.project / "first.txt"
        self.assertEqual(self.stage("project", token, path.name, b"one", directory=str(self.project))[0], 200)
        self.assertFalse(path.exists())
        self.assertEqual(self.request(f"project/uploads/{token}/save")[0], 200)
        self.assertEqual(self.request(f"project/uploads/{token}/save")[0], 200)
        another = "3" * 32
        self.assertEqual(self.stage("project", another, path.name, b"two", directory=str(self.worktree))[0], 400)
        self.assertEqual(self.stage("project", another, path.name, b"two", directory=str(self.project))[0], 200)
        self.assertEqual(self.request(f"project/uploads/{another}/save")[0], 400)
        self.assertEqual(path.read_bytes(), b"one")

    def test_cancel_wins_before_or_during_receipt(self):
        token = "4" * 32
        self.assertEqual(self.request(f"project/uploads/{token}/cancel")[0], 200)
        self.assertEqual(self.stage("project", token, "late.txt", b"late")[0], 400)
        token = "5" * 32
        reading, resume = threading.Event(), threading.Event()
        errors = []

        def read(_):
            reading.set()
            resume.wait(2)
            return b"x"

        def upload():
            try:
                self.storage.receive("project", self.project, token, "slow.txt", 2, read)
            except ValueError as error:
                errors.append(str(error))

        thread = threading.Thread(target=upload)
        thread.start()
        try:
            self.assertTrue(reading.wait(2))
            self.assertEqual(self.request(f"project/uploads/{token}/cancel")[0], 200)
            self.assertEqual(list(self.storage.staging.iterdir()), [])
        finally:
            resume.set()
            thread.join(2)
        self.assertEqual(errors, ["上传已取消"])

    def test_dsh_image_reaches_the_existing_native_message_adapter(self):
        token = "6" * 32
        content = b"synthetic image input"
        self.assertEqual(self.stage("dsh", token, "image.png", content, image="image/png")[0], 200)
        with patch.object(ccnb.dsh, "prompt") as prompt:
            status, _ = self.request("dsh/send", json.dumps({"uploads": [token]}))
        self.assertEqual(status, 200)
        image, = prompt.call_args.args[4]
        self.assertEqual(image["mediaType"], "image/png")
        self.assertEqual(base64.b64decode(image["data"]), content)


if __name__ == "__main__":
    unittest.main()
