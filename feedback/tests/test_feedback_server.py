"""Stdlib unittest suite for the standalone MaaPetit feedback service."""
from __future__ import annotations

import base64
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
import unittest.mock
import urllib.error
import urllib.parse
import urllib.request
import zipfile

FEEDBACK_DIR = Path(__file__).resolve().parents[1]
if str(FEEDBACK_DIR) not in sys.path:
    sys.path.insert(0, str(FEEDBACK_DIR))

import build_skill_zip  # noqa: E402
import server as fb_server  # noqa: E402
from skill import submit_feedback  # noqa: E402


class FeedbackServerTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)
        self.admin_token = "test-admin-token-0123456789abcdef"
        self.zip_path = self.tmp_path / "maapetit-feedback.zip"
        build_skill_zip.build_skill_zip(self.zip_path)
        self.app = fb_server.FeedbackApp(
            {
                "host": "127.0.0.1",
                "port": 0,
                "data_dir": str(self.tmp_path / "data"),
                "public_base_url": "https://feedback.example.com",
                "skill_zip_path": str(self.zip_path),
                "admin_token": self.admin_token,
            }
        )
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), fb_server.make_handler(self.app))
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self._thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self._thread.join(timeout=5)
        self._tmp.cleanup()

    def _req(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=body,
            method=method,
            headers=headers or {},
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
        except urllib.error.HTTPError as exc:
            return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()

    def _admin_headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        hdrs = {"Authorization": f"Bearer {self.admin_token}"}
        if extra:
            hdrs.update(extra)
        return hdrs

    def test_health_meta_and_static_pages(self) -> None:
        code, _, raw = self._req("GET", "/api/v1/health")
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(raw)["ok"])

        code, _, raw = self._req("GET", "/api/v1/meta")
        self.assertEqual(code, 200)
        meta = json.loads(raw)
        self.assertEqual(meta["public_base_url"], "https://feedback.example.com")
        self.assertIn("bug", meta["categories"])
        self.assertIn("fishing", meta["modules"])

        for route in ("/", "/skill", "/admin", "/t/FB-20261223-TEST"):
            code, hdrs, body = self._req("GET", route)
            self.assertEqual(code, 200, f"route={route}")
            self.assertIn("text/html", hdrs.get("content-type", ""))
            self.assertIn(b"<!DOCTYPE html>", body)

    def test_skill_zip_builder_and_download(self) -> None:
        code, hdrs, raw = self._req("GET", "/skill/maapetit-feedback.zip")
        self.assertEqual(code, 200)
        self.assertEqual(hdrs.get("content-type"), "application/zip")
        out_zip = self.tmp_path / "downloaded.zip"
        out_zip.write_bytes(raw)
        with zipfile.ZipFile(out_zip) as zf:
            names = set(zf.namelist())
        self.assertEqual(
            names,
            {
                "maapetit-feedback/README.md",
                "maapetit-feedback/SKILL.md",
                "maapetit-feedback/scripts/submit_feedback.py",
            },
        )

    def test_multipart_submission_followup_and_admin_lifecycle(self) -> None:
        sample_log = self.tmp_path / "run.log"
        sample_log.write_text("INFO started\nERROR failed step\n", encoding="utf-8")

        body, ctype = submit_feedback.encode_multipart(
            {
                "category": "bug",
                "module": "fishing",
                "title": "海岸自动钓鱼抛竿偏移测试",
                "app_version": "v0.2.6",
                "description": "在海岸灯塔附近连续出现抛竿偏短现象，附日志供排查。",
                "source": "user-agent-skill",
            },
            [sample_log],
        )
        code, _, raw = self._req("POST", "/api/v1/feedback", body=body, headers={"Content-Type": ctype})
        self.assertEqual(code, 201)
        created = json.loads(raw)
        self.assertTrue(created["ok"])
        tid = created["ticket_id"]
        token = created["lookup_token"]
        self.assertEqual(len(created["attachments"]), 1)
        att_id = created["attachments"][0]["id"]

        # Public lookup rejects wrong token and accepts valid token
        code, _, _ = self._req("GET", f"/api/v1/feedback/{tid}?token=wrong")
        self.assertEqual(code, 404)

        code, _, raw = self._req("GET", f"/api/v1/feedback/{tid}?token={urllib.parse.quote(token)}")
        self.assertEqual(code, 200)
        ticket = json.loads(raw)["ticket"]
        self.assertEqual(ticket["status"], "pending")
        self.assertEqual(ticket["title"], "海岸自动钓鱼抛竿偏移测试")

        # Admin auth guard
        code, _, _ = self._req("GET", "/api/v1/admin/stats")
        self.assertEqual(code, 401)

        # Admin stats & list
        code, _, raw = self._req("GET", "/api/v1/admin/stats", headers=self._admin_headers())
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(raw)["stats"]["total"], 1)

        code, _, raw = self._req("GET", "/api/v1/admin/feedbacks?status=pending", headers=self._admin_headers())
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(raw)["total"], 1)

        # Admin marks need_info & links issue URL
        patch_body = json.dumps(
            {
                "status": "need_info",
                "priority": "high",
                "github_issue_url": "https://github.com/architect9331/MaaPetit/issues/42",
                "public_reply": "请补充游戏分辨率截图",
                "maintainer_note": "等待补充材料",
            }
        ).encode("utf-8")
        code, _, raw = self._req(
            "PATCH",
            f"/api/v1/admin/feedbacks/{tid}",
            body=patch_body,
            headers=self._admin_headers({"Content-Type": "application/json"}),
        )
        self.assertEqual(code, 200)
        updated = json.loads(raw)["ticket"]
        self.assertEqual(updated["status"], "need_info")
        self.assertEqual(updated["github_issue_number"], 42)

        # User followup transitions need_info back to pending
        fup_body, fup_ctype = submit_feedback.encode_multipart(
            {"message": "已补充 16:9 窗口截图说明", "token": token},
            [],
        )
        code, _, raw = self._req(
            "POST",
            f"/api/v1/feedback/{tid}/followup",
            body=fup_body,
            headers={"Content-Type": fup_ctype},
        )
        self.assertEqual(code, 201)
        self.assertEqual(json.loads(raw)["status"], "pending")

        # Admin downloads attachment
        code, hdrs, att_bytes = self._req(
            "GET",
            f"/api/v1/admin/attachments/{att_id}",
            headers=self._admin_headers(),
        )
        self.assertEqual(code, 200)
        self.assertEqual(att_bytes, sample_log.read_bytes())
        self.assertEqual(hdrs.get("x-content-type-options"), "nosniff")

        # Admin deletes ticket and removes attachment directory
        code, _, raw = self._req(
            "DELETE",
            f"/api/v1/admin/feedbacks/{tid}",
            headers=self._admin_headers(),
        )
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(raw)["ok"])
        self.assertFalse((self.tmp_path / "data" / "attachments" / tid).exists())

    def test_json_submission_and_honeypot_rejection(self) -> None:
        # Honeypot filled -> rejected with 400
        spam = json.dumps(
            {
                "category": "bug",
                "module": "general",
                "title": "honeypot test",
                "description": "this submission should be rejected by honeypot",
                "website": "https://spam.example",
            }
        ).encode("utf-8")
        code, _, _ = self._req(
            "POST",
            "/api/v1/feedback",
            body=spam,
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(code, 400)

        # Valid JSON submission with base64 attachment
        payload = json.dumps(
            {
                "category": "feature",
                "module": "ui_client",
                "title": "支持快捷导出诊断摘要",
                "description": "希望在设置页提供一键复制脱敏诊断摘要按钮。",
                "attachments": [
                    {
                        "filename": "note.txt",
                        "content_type": "text/plain",
                        "content_base64": base64.b64encode(b"hello feedback").decode("ascii"),
                    }
                ],
            }
        ).encode("utf-8")
        code, _, raw = self._req(
            "POST",
            "/api/v1/feedback",
            body=payload,
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(code, 201)
        data = json.loads(raw)
        self.assertEqual(len(data["attachments"]), 1)

    def test_submit_feedback_sanitize_text(self) -> None:
        raw = "Authorization: Bearer abcdef0123456789xyz token=secret123456"
        sanitized = submit_feedback.sanitize_text(raw)
        self.assertNotIn("abcdef0123456789xyz", sanitized)
        self.assertNotIn("secret123456", sanitized)
        self.assertIn("<REDACTED>", sanitized)


if __name__ == "__main__":
    unittest.main()


class TestFeedbackServerAttestation(unittest.TestCase):
    def test_admin_attest_strips_ip_hash_and_stats(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.json"
            cfg_path.write_text(json.dumps({
                "host": "127.0.0.1",
                "port": 0,
                "data_dir": str(Path(tmp) / "data"),
                "public_base_url": "https://feedback.example.com",
                "skill_zip_path": str(Path(tmp) / "skill.zip"),
                "admin_token": "test-admin-token-123456",
            }), encoding="utf-8")
            cfg = fb_server.load_config(cfg_path)
            self.assertIn("attest_salt_secret", cfg)
            self.assertNotEqual(cfg["attest_salt_secret"], cfg["admin_token"])

            store = fb_server.FeedbackStore(Path(tmp) / "data")
            code = store.issue_attestation(
                digest="c" * 64,
                client_version="1.2.3",
                integrity_state="official_clean",
                ip_hash="deadbeef" * 8,
            )["code"]
            sanitized = fb_server.att_mod.sanitize_attestation_record(store.get_attestation(code))
            self.assertIsNotNone(sanitized)
            self.assertNotIn("ip_hash", sanitized)

            stats = store.admin_stats()
            self.assertIn("by_verification", stats)

    def test_preinspect_error_caches_failure(self) -> None:
        with unittest.mock.patch.object(
            fb_server.att_mod, "inspect_zip_bytes", side_effect=RuntimeError("boom")
        ):
            res = fb_server.FeedbackStore._preinspect_zip_files(
                [{"filename": "logs.zip", "data": b"PK\x03\x04fake"}]
            )
        self.assertIn(0, res)
        self.assertEqual(res[0].status_override, "not_client_bundle")
        self.assertEqual(res[0].reason, "inspect_error")

    def test_web_json_export_marked_unattested(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store = fb_server.FeedbackStore(Path(tmp) / "data")
            with store._connect() as conn:
                outcome = store._verify_zip_attachment(
                    conn, "FB-TEST-1", "MaaPetit-logs.json", b"{}", fb_server.utc_now_iso()
                )
            self.assertIsNotNone(outcome)
            self.assertEqual(outcome.status, "unattested")
            self.assertEqual(outcome.reason, "web_json_export")
