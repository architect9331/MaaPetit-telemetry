"""Unit tests for ZIP bundle attestation, cross-language vectors, and ZIP bomb guards."""
from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import zipfile

FEEDBACK_DIR = Path(__file__).resolve().parents[1]
if str(FEEDBACK_DIR) not in sys.path:
    sys.path.insert(0, str(FEEDBACK_DIR))

import attestation as att_mod
import server as fb_server


def _build_zip(entries: list[tuple[str, bytes | None]], *, compress: int = zipfile.ZIP_DEFLATED) -> bytes:
    """Build an in-memory ZIP. Pass bytes=None for a directory entry."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=compress) as zf:
        for name, data in entries:
            if data is None:
                zf.writestr(name if name.endswith("/") else name + "/", b"")
            else:
                zf.writestr(name, data)
    return buf.getvalue()


def _expected_digest_from_entries(entries: list[tuple[str, bytes | None]]) -> str:
    pairs = [
        (name, hashlib.sha256(data).hexdigest())
        for name, data in entries
        if data is not None and name != att_mod.ATTESTATION_FILENAME
    ]
    return att_mod.compute_bundle_digest(pairs)


def _json_req(url: str, *, method: str = "GET", body: dict | None = None, headers: dict | None = None) -> tuple[int, dict]:
    raw = json.dumps(body).encode("utf-8") if body is not None else None
    hdrs = {"Accept": "application/json"}
    if raw is not None:
        hdrs["Content-Type"] = "application/json"
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=raw, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


class AttestationVectorTests(unittest.TestCase):
    """Fixed cross-language test vectors shared verbatim with Rust maapetit-core tests."""

    def test_cross_language_fixed_vectors(self) -> None:
        # Vector 1: Normal bundle (manifest + log)
        v1_entries: list[tuple[str, bytes | None]] = [
            ("export-manifest.txt", b"Exported: 2026-12-23\n\n[Environment]\n  Client: 1.2.3\n"),
            ("logs/client-main.log", b"2026-12-23 INFO started\n"),
        ]
        v1_zip = _build_zip(v1_entries)
        v1_ins = att_mod.inspect_zip_bytes(v1_zip)
        self.assertIsNone(v1_ins.status_override)
        self.assertEqual(v1_ins.computed_digest, _expected_digest_from_entries(v1_entries))

        # Vector 2: Chinese filename + UTF-8 byte-order sorting
        v2_entries: list[tuple[str, bytes | None]] = [
            ("logs/日志-主窗口.log", "你好 MaaPetit\n".encode("utf-8")),
            ("export-manifest.txt", b"Exported: 2026-12-23\n"),
            ("a.txt", b"alpha"),
        ]
        v2_zip = _build_zip(v2_entries)
        v2_ins = att_mod.inspect_zip_bytes(v2_zip)
        self.assertIsNone(v2_ins.status_override)
        self.assertEqual(v2_ins.computed_digest, _expected_digest_from_entries(v2_entries))

        # Vector 3: Contains empty directory entry (ignored in digest)
        v3_entries: list[tuple[str, bytes | None]] = [
            ("empty-dir/", None),
            ("export-manifest.txt", b"Exported: 2026-12-23\n"),
            ("nested/file.txt", b"content"),
        ]
        v3_zip = _build_zip(v3_entries)
        v3_ins = att_mod.inspect_zip_bytes(v3_zip)
        self.assertIsNone(v3_ins.status_override)
        self.assertEqual(v3_ins.computed_digest, _expected_digest_from_entries(v3_entries))

        # Vector 4 (Negative): Modifying ONLY the client version in manifest changes digest
        v4_entries: list[tuple[str, bytes | None]] = [
            ("export-manifest.txt", b"Exported: 2026-12-23\n\n[Environment]\n  Client: 9.9.9\n"),
            ("logs/client-main.log", b"2026-12-23 INFO started\n"),
        ]
        v4_ins = att_mod.inspect_zip_bytes(_build_zip(v4_entries))
        self.assertNotEqual(v1_ins.computed_digest, v4_ins.computed_digest)
        # Golden digests verified byte-for-byte identical with Rust attestation.rs
        self.assertEqual(v1_ins.computed_digest, "2804da4fba63fd7bf212223b9a78f482b51f7b370f1b210adc7a9d7016146301")
        self.assertEqual(v2_ins.computed_digest, "73fe7a4d4ff75aa84776a29225598b8add03599ae3b3be51dcc6e33aabf835e2")
        self.assertEqual(v3_ins.computed_digest, "78c7cd3dda88819e35e02614436d2c36629f678acb527be92bba2e518f435806")
        self.assertEqual(v4_ins.computed_digest, "12967ced3cffa11bdfe824280022c502c48f3203d439964f272ea7b8fff251e8")
        # Direct compute_bundle_digest parity for backslash and directory entries
        self.assertEqual(
            att_mod.compute_bundle_digest([
                ("empty-dir/", ""),
                ("export-manifest.txt", hashlib.sha256(b"Exported: 2026-12-23\n").hexdigest()),
                ("nested\\file.txt", hashlib.sha256(b"content").hexdigest()),
            ]),
            "78c7cd3dda88819e35e02614436d2c36629f678acb527be92bba2e518f435806",
        )

    def test_zip_bomb_blocked_by_actual_stream_limit_and_spoofed_header_rejected(self) -> None:
        # 1) 70 MiB of zeros compresses to ~70 KB in DEFLATE; streaming reader must abort at 64 MiB.
        bomb_payload = b"\x00" * (70 * 1024 * 1024)
        raw_zip = _build_zip(
            [
                ("export-manifest.txt", b"Exported: 2026-12-23\n"),
                ("huge.log", bomb_payload),
            ],
            compress=zipfile.ZIP_DEFLATED,
        )
        ins_bomb = att_mod.inspect_zip_bytes(raw_zip)
        self.assertEqual(ins_bomb.status_override, "unattested")
        self.assertEqual(ins_bomb.reason, "uncompressed_limit_exceeded")
        self.assertLessEqual(ins_bomb.total_uncompressed_bytes, att_mod.MAX_ZIP_UNCOMPRESSED_BYTES + att_mod.STREAM_CHUNK_BYTES)

        # 2) Spoofing header file_size (70 MiB -> 10 MiB) must still fail safely without trusting header.
        real_size_bytes = struct.pack("<I", 70 * 1024 * 1024)
        spoofed_size_bytes = struct.pack("<I", 10 * 1024 * 1024)
        self.assertIn(real_size_bytes, raw_zip)
        patched_zip = raw_zip.replace(real_size_bytes, spoofed_size_bytes)
        ins_spoofed = att_mod.inspect_zip_bytes(patched_zip)
        self.assertEqual(ins_spoofed.status_override, "unattested")
        self.assertIn(ins_spoofed.reason, ("uncompressed_limit_exceeded", "zip_read_error"))

    def test_manifest_signal_parsing(self) -> None:
        manifest = (
            "Exported: 2026-12-23\n\n"
            "[Client context]\n"
            "  Client version: 1.5.0\n"
            "  Run-ID: run-abc-123\n"
            "  Task-ID: task-99\n\n"
            "[Integrity]\n"
            "  Status: official_clean\n\n"
            "[Content Anchors]\n"
            "  client-main.log: ok\n"
            "  incident-1.jsonl: externally_modified\n"
            "  maafw.log: unmanaged\n"
        )
        signals = att_mod.parse_manifest_signals(manifest)
        self.assertEqual(signals["run_id"], "run-abc-123")
        self.assertEqual(signals["task_id"], "task-99")
        self.assertEqual(signals["content_status"], "externally_modified")
        self.assertEqual(signals["anchor_counts"], {"ok": 1, "externally_modified": 1, "unmanaged": 1})


class AttestationEndToEndTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmpdir.name) / "data"
        self.admin_token = "a" * 64
        self.cfg = {
            "host": "127.0.0.1",
            "port": 0,
            "data_dir": str(self.data_dir),
            "public_base_url": "http://127.0.0.1",
            "skill_zip_path": str(Path(self.tmpdir.name) / "skill.zip"),
            "admin_token": self.admin_token,
        }
        self.app = fb_server.FeedbackApp(self.cfg)
        self.httpd = fb_server.ThreadingHTTPServer(("127.0.0.1", 0), fb_server.make_handler(self.app))
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.tmpdir.cleanup()

    def _submit_zip(self, zip_bytes: bytes, title: str = "Bug test report") -> tuple[int, dict]:
        return _json_req(
            f"{self.base}/api/v1/feedback",
            method="POST",
            body={
                "category": "bug",
                "module": "general",
                "title": title,
                "description": "Testing log verification end to end.",
                "attachments": [
                    {
                        "filename": "MaaPetit-logs.zip",
                        "content_type": "application/zip",
                        "content_base64": base64.b64encode(zip_bytes).decode("ascii"),
                    }
                ],
            },
        )

    def test_all_six_labels_and_followup_reuse_and_admin_tools(self) -> None:
        base_entries: list[tuple[str, bytes | None]] = [
            (
                "export-manifest.txt",
                b"Exported: 2026-12-23\n\n[Content Anchors]\n  client-main.log: ok\n",
            ),
            ("client-main.log", b"hello world\n"),
        ]
        digest = _expected_digest_from_entries(base_entries)

        # 1. Issue code via POST /api/v1/attest
        st, issued = _json_req(
            f"{self.base}/api/v1/attest",
            method="POST",
            body={"digest": digest, "client_version": "1.2.3", "integrity_state": "official_clean"},
        )
        self.assertEqual(st, 201)
        code = issued["code"]
        self.assertTrue(issued.get("issued_at"))
        self.assertTrue(issued.get("expires_at"))
        self.assertRegex(code, att_mod.CODE_RE)

        att_json = json.dumps({"schema": 1, "code": code, "digest": digest}).encode("utf-8")
        verified_zip = _build_zip(base_entries + [("attestation.json", att_json)])

        # 2. Submit valid bundle -> verified
        st, created = self._submit_zip(verified_zip, "Verified bundle")
        self.assertEqual(st, 201)
        tid1 = created["ticket_id"]
        tok1 = created["lookup_token"]
        self.assertEqual(created["attachments"][0]["log_verification"], "verified")

        # 3. Same-ticket followup with same ZIP -> still verified
        st, fup = _json_req(
            f"{self.base}/api/v1/feedback/{tid1}/followup?token={tok1}",
            method="POST",
            body={
                "message": "Re-uploading same bundle",
                "attachments": [
                    {
                        "filename": "MaaPetit-logs.zip",
                        "content_type": "application/zip",
                        "content_base64": base64.b64encode(verified_zip).decode("ascii"),
                    }
                ],
            },
        )
        self.assertEqual(st, 201)
        self.assertEqual(fup["attachments"][0]["log_verification"], "verified")

        # 4. Different ticket with same ZIP -> reused
        st, created2 = self._submit_zip(verified_zip, "Reused bundle")
        self.assertEqual(st, 201)
        self.assertEqual(created2["attachments"][0]["log_verification"], "reused")
        self.assertEqual(created2["attachments"][0]["verification_meta"]["reused_from_ticket_id"], tid1)

        # 5. Tampered bundle (modified manifest after issuing) -> fingerprint_mismatch
        tampered_zip = _build_zip(
            [
                ("export-manifest.txt", b"Exported: 2026-12-23 MODIFIED\n"),
                ("client-main.log", b"hello world\n"),
                ("attestation.json", att_json),
            ]
        )
        st, created3 = self._submit_zip(tampered_zip, "Modified bundle")
        self.assertEqual(st, 201)
        self.assertEqual(created3["attachments"][0]["log_verification"], "fingerprint_mismatch")

        # 6. Non-client ZIP (no export-manifest.txt) -> not_client_bundle
        non_client_zip = _build_zip([("random.txt", b"not a client log")])
        st, created4 = self._submit_zip(non_client_zip, "Random zip")
        self.assertEqual(st, 201)
        self.assertEqual(created4["attachments"][0]["log_verification"], "not_client_bundle")

        # 7. Client ZIP without attestation.json -> unattested
        unattested_zip = _build_zip(base_entries)
        st, created5 = self._submit_zip(unattested_zip, "Offline bundle")
        self.assertEqual(st, 201)
        self.assertEqual(created5["attachments"][0]["log_verification"], "unattested")

        # 8. Admin lookup & inspect decoder
        admin_hdr = {"Authorization": f"Bearer {self.admin_token}"}
        st, rec = _json_req(f"{self.base}/api/v1/admin/attest/{code}", headers=admin_hdr)
        self.assertEqual(st, 200)
        self.assertEqual(rec["attestation"]["state"], "used")
        self.assertEqual(rec["attestation"]["ticket_id"], tid1)

        st, inspected = _json_req(
            f"{self.base}/api/v1/admin/attest/inspect",
            method="POST",
            headers=admin_hdr,
            body={
                "attachments": [
                    {
                        "filename": "MaaPetit-logs.zip",
                        "content_base64": base64.b64encode(verified_zip).decode("ascii"),
                    }
                ]
            },
        )
        self.assertEqual(st, 200)
        self.assertEqual(inspected["inspection"]["manifest_signals"]["content_status"], "ok")

    def test_expired_and_seven_day_retention_with_injected_clock(self) -> None:
        t0 = datetime(2026, 12, 1, 0, 0, 0, tzinfo=timezone.utc)
        entries: list[tuple[str, bytes | None]] = [
            ("export-manifest.txt", b"Exported: 2026-12-01\n"),
            ("a.log", b"abc"),
        ]
        digest = _expected_digest_from_entries(entries)
        issued = self.app.store.issue_attestation(digest, "1.0.0", "unofficial_build", "iphash", now=t0)
        att_json = json.dumps({"schema": 1, "code": issued["code"], "digest": digest}).encode("utf-8")
        zbytes = _build_zip(entries + [("attestation.json", att_json)])

        # Evaluate 25 hours later -> expired (no sleep!)
        ins = att_mod.inspect_zip_bytes(zbytes)
        outcome = att_mod.evaluate_verification(
            ins,
            self.app.store.get_attestation,
            ticket_id="FB-20261202-ABCD",
            now=t0 + timedelta(hours=25),
        )
        self.assertEqual(outcome.status, "expired")
        self.assertFalse(outcome.should_mark_used)
        # Re-evaluating on same ticket must STILL be expired (never upgraded to verified)
        outcome_again = att_mod.evaluate_verification(
            ins,
            self.app.store.get_attestation,
            ticket_id="FB-20261202-ABCD",
            now=t0 + timedelta(hours=26),
        )
        self.assertEqual(outcome_again.status, "expired")
        # Daily-salted IP hash must rotate across UTC days
        h1 = att_mod.hash_ip("203.0.113.5", "secret", now=t0)
        h2 = att_mod.hash_ip("203.0.113.5", "secret", now=t0 + timedelta(days=1))
        self.assertNotEqual(h1, h2)

        # Issuing another code 8 days later prunes the expired one from 8 days ago
        self.app.store.issue_attestation(digest, "1.0.0", "official_clean", "iphash", now=t0 + timedelta(days=8))
        self.assertIsNone(self.app.store.get_attestation(issued["code"]))




class TestAttestationReviewFixes(unittest.TestCase):
    def test_eocd_entry_limit_rejects_before_infolist(self) -> None:
        # Build a minimal fake EOCD claiming 201 entries (over MAX_ZIP_ENTRIES=200)
        import struct
        fake_eocd = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, 201, 201, 0, 0, 0)
        insp = att_mod.inspect_zip_bytes(fake_eocd)
        self.assertEqual(insp.status_override, "not_client_bundle")
        self.assertEqual(insp.reason, "too_many_entries")
        self.assertEqual(insp.entry_count, 201)

    def test_missing_or_invalid_expires_at_fails_closed(self) -> None:
        insp = att_mod.ZipInspection(
            computed_digest="a" * 64,
            attestation={"code": "MPA-ABCDE-12345", "digest": "a" * 64},
        )
        outcome = att_mod.evaluate_verification(
            insp,
            lambda _c: {"code": "MPA-ABCDE-12345", "digest": "a" * 64, "state": "issued", "expires_at": ""},
        )
        self.assertEqual(outcome.status, "expired")
        self.assertEqual(outcome.reason, "missing_or_invalid_expiry")

    def test_admin_inspect_treats_used_code_as_verified(self) -> None:
        insp = att_mod.ZipInspection(
            computed_digest="b" * 64,
            attestation={"code": "MPA-ABCDE-56789", "digest": "b" * 64},
        )
        rec = {
            "code": "MPA-ABCDE-56789",
            "digest": "b" * 64,
            "state": "used",
            "ticket_id": "FB-20261223-0001",
            "ip_hash": "secret-hash",
            "expires_at": "2099-01-01T00:00:00Z",
        }
        outcome = att_mod.evaluate_verification(insp, lambda _c: rec, ticket_id=None, is_admin_inspect=True)
        self.assertEqual(outcome.status, "verified")
        self.assertEqual(outcome.reason, "already_used_in_ticket")
        self.assertEqual(outcome.reused_from_ticket_id, "FB-20261223-0001")
        pub = outcome.public_record()
        self.assertIsNotNone(pub)
        self.assertNotIn("ip_hash", pub)

    def test_non_admin_used_code_without_ticket_id_is_reused(self) -> None:
        insp = att_mod.ZipInspection(
            computed_digest="b" * 64,
            attestation={"code": "MPA-ABCDE-56789", "digest": "b" * 64},
        )
        rec = {
            "code": "MPA-ABCDE-56789",
            "digest": "b" * 64,
            "state": "used",
            "ticket_id": "FB-20261223-0001",
            "expires_at": "2099-01-01T00:00:00Z",
        }
        outcome = att_mod.evaluate_verification(insp, lambda _c: rec, ticket_id=None)
        self.assertEqual(outcome.status, "reused")
        self.assertEqual(outcome.reused_from_ticket_id, "FB-20261223-0001")




class TestTicketAggregationAndProxy(unittest.TestCase):
    def test_tampering_signal_is_not_softened_by_a_clean_attachment(self) -> None:
        self.assertFalse(
            att_mod.should_replace_ticket_verification("fingerprint_mismatch", "verified")
        )
        self.assertTrue(
            att_mod.should_replace_ticket_verification("verified", "fingerprint_mismatch")
        )

    def test_central_directory_walk_rejects_forged_entry_count(self) -> None:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("export-manifest.txt", b"x")
            for i in range(200):
                zf.writestr("logs/%d.log" % i, b"y")
        data = bytearray(buf.getvalue())
        eocd = data.rfind(att_mod.EOCD_SIG)
        struct.pack_into("<H", data, eocd + 10, 1)
        ins = att_mod.inspect_zip_bytes(bytes(data))
        self.assertEqual(ins.status_override, "not_client_bundle")
        self.assertEqual(ins.reason, "invalid_central_directory")

    def test_payload_with_zip64_signature_bytes_is_still_accepted(self) -> None:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
            zf.writestr("export-manifest.txt", b"x")
            zf.writestr("logs/0.log", b"abcPK" + bytes((6, 6)) + b"def")
        ins = att_mod.inspect_zip_bytes(buf.getvalue())
        self.assertIsNone(ins.status_override)
        self.assertNotEqual(ins.reason, "zip64_unsupported")

    def test_zip64_locator_is_rejected(self) -> None:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("export-manifest.txt", b"x")
        data = bytearray(buf.getvalue())
        eocd = data.rfind(att_mod.EOCD_SIG)
        data = data[:eocd] + att_mod.ZIP64_LOCATOR_SIG + b"\x00" * 16 + data[eocd:]
        ins = att_mod.inspect_zip_bytes(bytes(data))
        self.assertEqual(ins.status_override, "not_client_bundle")
        self.assertEqual(ins.reason, "zip64_unsupported")

    def test_zip64_sentinel_is_rejected(self) -> None:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("export-manifest.txt", b"x")
        data = bytearray(buf.getvalue())
        eocd = data.rfind(att_mod.EOCD_SIG)
        struct.pack_into("<H", data, eocd + 10, 0xFFFF)
        ins = att_mod.inspect_zip_bytes(bytes(data))
        self.assertEqual(ins.reason, "zip64_unsupported")

    def test_trailing_decoy_eocd_is_rejected(self) -> None:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("export-manifest.txt", b"x")
        data = bytes(buf.getvalue()) + att_mod.EOCD_SIG + b"\x00" * 18
        ins = att_mod.inspect_zip_bytes(data)
        self.assertEqual(ins.status_override, "not_client_bundle")

    def test_resolve_client_ip_trusts_only_configured_proxies(self) -> None:
        import server as fb_server

        cfg = {"trusted_proxies": ["127.0.0.1"]}
        headers = {"CF-Connecting-IP": "1.2.3.4"}
        self.assertEqual(
            fb_server.resolve_client_ip("203.0.113.9", headers, cfg), "203.0.113.9"
        )
        self.assertEqual(
            fb_server.resolve_client_ip(
                "127.0.0.1",
                {"X-Real-IP": "198.51.100.7", "X-Forwarded-For": "10.0.0.1, 198.51.100.8"},
                cfg,
            ),
            "198.51.100.7",
        )
        self.assertEqual(
            fb_server.resolve_client_ip(
                "127.0.0.1", {"X-Forwarded-For": "10.0.0.1, 198.51.100.9"}, cfg
            ),
            "198.51.100.9",
        )
        self.assertEqual(
            fb_server.resolve_client_ip(
                "127.0.0.1", {"CF-Connecting-IP": "1.2.3.4"}, {"trusted_proxies": []}
            ),
            "127.0.0.1",
        )


if __name__ == "__main__":
    unittest.main()
