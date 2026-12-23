#!/usr/bin/env python3
"""Lightweight self-hosted feedback service for MaaPetit (feedback.maapetit.com).

Stdlib-only Python 3 HTTP server + SQLite + local attachment storage.
Designed for both QQ-group web users and AI Agents (user-side Skill & owner-side MCP).
"""
from __future__ import annotations

import base64
from collections import defaultdict, deque
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import hmac
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import sys
import threading
import time
import urllib.parse

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

import attestation as att_mod

ALLOWED_CATEGORIES = {
    "bug": "Bug 报错",
    "feature": "功能建议",
    "ux": "体验优化",
    "question": "使用咨询",
}

ALLOWED_MODULES = {
    "general": "通用 / 启动与更新",
    "connection": "窗口连接 / 画面与 HDR",
    "daily": "日常领奖 / 自动寻路",
    "fishing": "自动钓鱼（海岸/定点/街市）",
    "cooking": "自动做菜",
    "resident_assist": "常驻辅助",
    "workbench": "内置规划工作台",
    "ui_client": "桌面客户端界面",
    "linux": "Linux 兼容",
    "other": "其他",
}

ALLOWED_STATUSES = {
    "pending": "待处理",
    "triaging": "排查中",
    "need_info": "需要补充信息",
    "issue_created": "已转 GitHub Issue",
    "duplicate": "重复已合并",
    "resolved": "已解决",
    "ignored": "已忽略",
}

ALLOWED_PRIORITIES = {"low", "normal", "high", "critical"}
ALLOWED_SOURCES = {"web", "user-agent-skill", "api"}
ALLOWED_EXTENSIONS = {
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".bmp",
    ".zip",
    ".log",
    ".txt",
    ".json",
    ".md",
}

TICKET_ID_RE = re.compile(r"^FB-\d{8}-[A-Z0-9]{4,8}$")
ATT_ID_RE = re.compile(r"^[a-f0-9]{24,32}$")
SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._\-\u4e00-\u9fff]+")

MAX_FILES_PER_SUBMISSION = 6
MAX_SINGLE_FILE_BYTES = 26 * 1024 * 1024  # 26 MiB (fits MaaPetit 24.5 MB log export zip)
MAX_TOTAL_BODY_BYTES = 34 * 1024 * 1024  # 34 MiB


def _safe_json_dict(raw: object) -> dict:
    if not raw or not isinstance(raw, str):
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def derive_attest_salt(admin_token: str) -> str:
    """Domain-separated fallback salt for the per-day IP hash."""
    return hmac.new(
        str(admin_token).encode("utf-8"),
        b"maapetit-attest-ip-salt-v1",
        hashlib.sha256,
    ).hexdigest()


def load_config(config_path: Path) -> dict:
    data = json.loads(config_path.read_text(encoding="utf-8"))
    if not data.get("admin_token"):
        raise ValueError("Missing admin_token in config")
    data.setdefault("host", "127.0.0.1")
    data.setdefault("port", 19425)
    data.setdefault("data_dir", str(BASE_DIR / "data"))
    data.setdefault("public_base_url", "https://feedback.maapetit.com")
    data.setdefault("skill_zip_path", str(BASE_DIR / "skill" / "maapetit-feedback.zip"))
    data.setdefault("trusted_proxies", ["127.0.0.1", "::1"])
    if not data.get("attest_salt_secret"):
        # Derive a domain-separated fallback salt so legacy configs never reuse raw admin_token.
        data["attest_salt_secret"] = derive_attest_salt(data["admin_token"])
        sys.stderr.write("[config] attest_salt_secret not set; using HMAC-derived fallback salt\n")
    return data


DEFAULT_TRUSTED_PROXIES = ("127.0.0.1", "::1")


def resolve_client_ip(peer_ip: str, headers, config: dict) -> str:
    """Resolve the client address, trusting proxy headers only from trusted peers.

    Only headers our own reverse proxy overwrites are read: X-Real-IP, then the
    last hop of X-Forwarded-For ($proxy_add_x_forwarded_for appends the peer).
    An explicit empty trusted_proxies list means "trust no proxy".
    """
    raw = config.get("trusted_proxies")
    trusted = set(raw) if isinstance(raw, (list, tuple)) else set(DEFAULT_TRUSTED_PROXIES)
    if peer_ip not in trusted:
        return peer_ip
    real_ip = (headers.get("X-Real-IP") or "").strip()
    if real_ip:
        return real_ip
    forwarded = headers.get("X-Forwarded-For") or ""
    if forwarded:
        return forwarded.split(",")[-1].strip()
    return peer_ip


def sanitize_filename(name: str) -> str:
    base = Path(name or "attachment.bin").name.strip()
    base = SAFE_FILENAME_RE.sub("_", base).strip("._")
    if not base:
        base = "attachment.bin"
    if len(base) > 100:
        stem = Path(base).stem[:80]
        suffix = Path(base).suffix[:16]
        base = f"{stem}{suffix}"
    return base


def validate_extension(filename: str) -> str:
    ext = Path(filename).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise ValueError(
            f"不支持的附件格式 `{ext or '(无后缀)'}`，仅支持图片(.png/.jpg/.webp/.gif)与日志(.zip/.log/.txt/.json/.md)"
        )
    return ext


def parse_content_disposition(header_val: str) -> dict[str, str]:
    params: dict[str, str] = {}
    parts = header_val.split(";")
    for part in parts[1:]:
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        k = k.strip().lower()
        v = v.strip()
        if len(v) >= 2 and v[0] == '"' and v[-1] == '"':
            v = v[1:-1]
        if k.endswith("*"):
            # RFC 5987 e.g. filename*=UTF-8''foo%20bar.png
            base_k = k[:-1]
            if "''" in v:
                _, encoded = v.split("''", 1)
                params[base_k] = urllib.parse.unquote(encoded)
            else:
                params[base_k] = urllib.parse.unquote(v)
        elif k not in params:
            params[k] = v
    return params


def parse_multipart(body: bytes, content_type: str) -> tuple[dict[str, str], list[dict]]:
    m = re.search(r'boundary=(?:"([^"]+)"|([^;\s]+))', content_type, re.IGNORECASE)
    if not m:
        raise ValueError("Invalid multipart/form-data boundary")
    boundary = (m.group(1) or m.group(2)).encode("latin-1")
    delimiter = b"--" + boundary
    raw_parts = body.split(delimiter)
    fields: dict[str, str] = {}
    files: list[dict] = []

    for part in raw_parts[1:]:
        if part.startswith(b"--"):
            break
        if part.startswith(b"\r\n"):
            part = part[2:]
        elif part.startswith(b"\n"):
            part = part[1:]
        if part.endswith(b"\r\n"):
            part = part[:-2]
        elif part.endswith(b"\n"):
            part = part[:-1]

        sep_idx = part.find(b"\r\n\r\n")
        sep_len = 4
        if sep_idx == -1:
            sep_idx = part.find(b"\n\n")
            sep_len = 2
        if sep_idx == -1:
            continue

        raw_headers = part[:sep_idx].decode("utf-8", errors="replace")
        content = part[sep_idx + sep_len :]
        headers: dict[str, str] = {}
        for line in raw_headers.splitlines():
            if ":" in line:
                hk, hv = line.split(":", 1)
                headers[hk.strip().lower()] = hv.strip()

        disp = parse_content_disposition(headers.get("content-disposition", ""))
        name = disp.get("name", "")
        if not name:
            continue

        if "filename" in disp:
            fname = disp["filename"]
            if not fname and not content:
                continue
            files.append(
                {
                    "field": name,
                    "filename": fname or "upload.bin",
                    "content_type": headers.get("content-type", "application/octet-stream"),
                    "data": content,
                }
            )
        else:
            fields[name] = content.decode("utf-8", errors="replace")

    return fields, files


class RateLimiter:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[str, deque[float]] = defaultdict(deque)

    def check_and_hit(self, key: str, max_hits: int, window_seconds: int) -> bool:
        now = time.monotonic()
        cutoff = now - window_seconds
        with self._lock:
            q = self._buckets[key]
            while q and q[0] < cutoff:
                q.popleft()
            if len(q) >= max_hits:
                return False
            q.append(now)
            return True


class FeedbackStore:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.attachments_dir = data_dir / "attachments"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.attachments_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = data_dir / "feedback.db"
        self._lock = threading.Lock()
        self._init_db()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS feedbacks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_id TEXT NOT NULL UNIQUE,
                    lookup_token TEXT NOT NULL,
                    category TEXT NOT NULL,
                    module TEXT NOT NULL,
                    title TEXT NOT NULL,
                    app_version TEXT NOT NULL DEFAULT '',
                    os_info TEXT NOT NULL DEFAULT '',
                    display_info TEXT NOT NULL DEFAULT '',
                    description TEXT NOT NULL,
                    repro_steps TEXT NOT NULL DEFAULT '',
                    expected_vs_actual TEXT NOT NULL DEFAULT '',
                    self_check_summary TEXT NOT NULL DEFAULT '',
                    log_excerpt TEXT NOT NULL DEFAULT '',
                    contact TEXT NOT NULL DEFAULT '',
                    source TEXT NOT NULL DEFAULT 'web',
                    agent_meta TEXT NOT NULL DEFAULT '',
                    client_ip TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'pending',
                    priority TEXT NOT NULL DEFAULT 'normal',
                    github_issue_url TEXT NOT NULL DEFAULT '',
                    github_issue_number INTEGER,
                    maintainer_note TEXT NOT NULL DEFAULT '',
                    public_reply TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_feedbacks_status ON feedbacks(status);
                CREATE INDEX IF NOT EXISTS idx_feedbacks_created ON feedbacks(created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_feedbacks_category ON feedbacks(category);

                CREATE TABLE IF NOT EXISTS attachments (
                    id TEXT PRIMARY KEY,
                    ticket_id TEXT NOT NULL,
                    followup_id INTEGER,
                    orig_filename TEXT NOT NULL,
                    stored_relpath TEXT NOT NULL,
                    content_type TEXT NOT NULL,
                    size_bytes INTEGER NOT NULL,
                    sha256 TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(ticket_id) REFERENCES feedbacks(ticket_id) ON DELETE CASCADE
                );
                CREATE INDEX IF NOT EXISTS idx_attachments_ticket ON attachments(ticket_id);

                CREATE TABLE IF NOT EXISTS followups (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_id TEXT NOT NULL,
                    author_role TEXT NOT NULL DEFAULT 'user',
                    message TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(ticket_id) REFERENCES feedbacks(ticket_id) ON DELETE CASCADE
                );
                CREATE INDEX IF NOT EXISTS idx_followups_ticket ON followups(ticket_id);

                CREATE TABLE IF NOT EXISTS attestations (
                    code TEXT PRIMARY KEY,
                    digest TEXT NOT NULL,
                    client_version TEXT NOT NULL DEFAULT '',
                    integrity_state TEXT NOT NULL DEFAULT '',
                    ip_hash TEXT NOT NULL DEFAULT '',
                    state TEXT NOT NULL DEFAULT 'issued',
                    ticket_id TEXT NOT NULL DEFAULT '',
                    used_at TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_attestations_created ON attestations(created_at);
                """
            )
            self._ensure_column(conn, "feedbacks", "log_verification", "TEXT NOT NULL DEFAULT ''")
            self._ensure_column(conn, "feedbacks", "verification_meta", "TEXT NOT NULL DEFAULT ''")
            self._ensure_column(conn, "attachments", "log_verification", "TEXT NOT NULL DEFAULT ''")
            self._ensure_column(conn, "attachments", "verification_meta", "TEXT NOT NULL DEFAULT ''")

    @staticmethod
    def _ensure_column(conn: sqlite3.Connection, table: str, column: str, ddl: str) -> None:
        cols = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        if column not in cols:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")

    def _gen_ticket_id(self, conn: sqlite3.Connection) -> str:
        day = datetime.now(timezone.utc).strftime("%Y%m%d")
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        for _ in range(20):
            suffix = "".join(secrets.choice(alphabet) for _ in range(4))
            tid = f"FB-{day}-{suffix}"
            row = conn.execute(
                "SELECT 1 FROM feedbacks WHERE ticket_id = ?", (tid,)
            ).fetchone()
            if not row:
                return tid
        return f"FB-{day}-{secrets.token_hex(3).upper()}"

    def issue_attestation(
        self,
        digest: str,
        client_version: str,
        integrity_state: str,
        ip_hash: str,
        *,
        now: datetime | None = None,
    ) -> dict:
        clean_digest = (digest or "").strip().lower()
        if not att_mod.DIGEST_RE.match(clean_digest):
            raise ValueError("Invalid bundle digest")
        ver = (client_version or "").strip()[:64]
        integrity = (integrity_state or "").strip()[:64]
        now_dt = att_mod.utc_now(now)
        now_iso = att_mod.format_iso(now_dt)
        expires_iso = att_mod.compute_expires_at(now_dt)
        cutoff_iso = att_mod.compute_retention_cutoff(now_dt)

        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM attestations WHERE created_at < ?", (cutoff_iso,))
            code = ""
            for _ in range(10):
                candidate = att_mod.generate_code()
                if not conn.execute("SELECT 1 FROM attestations WHERE code = ?", (candidate,)).fetchone():
                    code = candidate
                    break
            if not code:
                raise RuntimeError("Failed to allocate attestation code")
            conn.execute(
                """
                INSERT INTO attestations (
                    code, digest, client_version, integrity_state, ip_hash,
                    state, ticket_id, used_at, created_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, 'issued', '', '', ?, ?)
                """,
                (code, clean_digest, ver, integrity, ip_hash[:64], now_iso, expires_iso),
            )
            conn.commit()
        return {"code": code, "issued_at": now_iso, "expires_at": expires_iso}

    def get_attestation(self, code: str) -> dict | None:
        clean = (code or "").strip().upper()
        if not att_mod.CODE_RE.match(clean):
            return None
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM attestations WHERE code = ?", (clean,)).fetchone()
        return dict(row) if row else None

    def inspect_zip_admin(self, zip_bytes: bytes, *, now: datetime | None = None) -> dict:
        inspection = att_mod.inspect_zip_bytes(zip_bytes)
        with self._connect() as conn:
            def _lookup(code: str) -> dict | None:
                row = conn.execute("SELECT * FROM attestations WHERE code = ?", (code,)).fetchone()
                return dict(row) if row else None

            outcome = att_mod.evaluate_verification(inspection, _lookup, ticket_id=None, is_admin_inspect=True, now=now)
        return {
            "verification": outcome.status,
            "verification_label": att_mod.VERIFICATION_LABELS.get(outcome.status, outcome.status),
            "meta": outcome.to_meta(),
            "entry_count": inspection.entry_count,
            "total_uncompressed_bytes": inspection.total_uncompressed_bytes,
            "attestation_payload": inspection.attestation,
            "manifest_signals": inspection.manifest_signals,
            "record": outcome.public_record(),
        }

    @staticmethod
    def _validate_attachment_envelope(files: list[dict]) -> None:
        """Cheap size/count checks, so hostile uploads never reach ZIP inspection."""
        if len(files) > MAX_FILES_PER_SUBMISSION:
            raise ValueError(f"单次最多上传 {MAX_FILES_PER_SUBMISSION} 个附件")
        total = 0
        for f in files:
            data = f.get("data") or b""
            size = len(data)
            if size == 0:
                continue
            if size > MAX_SINGLE_FILE_BYTES:
                raise ValueError(
                    f"附件 `{f.get('filename')}` 超过单个文件大小上限"
                    f"（{MAX_SINGLE_FILE_BYTES // (1024 * 1024)} MB）"
                )
            total += size
            if total > MAX_TOTAL_BODY_BYTES:
                raise ValueError(
                    f"附件总大小超过上限（{MAX_TOTAL_BODY_BYTES // (1024 * 1024)} MB）"
                )

    @staticmethod
    def _preinspect_zip_files(files: list[dict]) -> dict[int, att_mod.ZipInspection]:
        """Run CPU/IO-intensive streaming ZIP inspection BEFORE acquiring self._lock."""
        inspections: dict[int, att_mod.ZipInspection] = {}
        for idx, f in enumerate(files):
            filename = sanitize_filename(str(f.get("filename") or "attachment"))
            if Path(filename).suffix.lower() != ".zip":
                continue
            data = f.get("data")
            if isinstance(data, (bytes, bytearray)) and len(data) > 0:
                try:
                    inspections[idx] = att_mod.inspect_zip_bytes(bytes(data))
                except Exception as exc:
                    sys.stderr.write(f"[{utc_now_iso()}] zip pre-inspect degraded: {exc!r}\n")
                    inspections[idx] = att_mod.ZipInspection(
                        status_override="unattested",
                        reason="inspect_error",
                    )
        return inspections

    def _verify_zip_attachment(
        self,
        conn: sqlite3.Connection,
        ticket_id: str,
        filename: str,
        data: bytes,
        now_iso: str,
        precomputed: att_mod.ZipInspection | None = None,
    ) -> att_mod.VerificationOutcome | None:
        suffix = Path(filename).suffix.lower()
        if suffix != ".zip":
            if suffix == ".json":
                return att_mod.VerificationOutcome(
                    status="unattested",
                    reason="web_json_export",
                )
            return att_mod.VerificationOutcome(
                status="not_client_bundle",
                reason="non_zip_attachment",
            )
        try:
            inspection = precomputed if precomputed is not None else att_mod.inspect_zip_bytes(data)

            def _lookup(code: str) -> dict | None:
                row = conn.execute("SELECT * FROM attestations WHERE code = ?", (code,)).fetchone()
                return dict(row) if row else None

            outcome = att_mod.evaluate_verification(inspection, _lookup, ticket_id=ticket_id)
            if outcome.should_mark_used and outcome.code:
                cur = conn.execute(
                    """
                    UPDATE attestations
                    SET state = 'used', ticket_id = ?, used_at = ?
                    WHERE code = ? AND state = 'issued'
                    """,
                    (ticket_id, now_iso, outcome.code),
                )
                if cur.rowcount == 0:
                    outcome = att_mod.evaluate_verification(inspection, _lookup, ticket_id=ticket_id)
            return outcome
        except Exception as exc:
            sys.stderr.write(f"[{utc_now_iso()}] zip verification degraded: {exc!r}\n")
            return att_mod.VerificationOutcome(status="unattested", reason="verification_error")

    def _save_attachments(
        self,
        conn: sqlite3.Connection,
        ticket_id: str,
        files: list[dict],
        followup_id: int | None = None,
        zip_inspections: dict[int, att_mod.ZipInspection] | None = None,
    ) -> list[dict]:
        if len(files) > MAX_FILES_PER_SUBMISSION:
            raise ValueError(f"单次最多上传 {MAX_FILES_PER_SUBMISSION} 个附件")
        self._validate_attachment_envelope(files)
        prepared = []
        for idx, f in enumerate(files):
            data = f["data"]
            size = len(data)
            if size == 0:
                continue
            safe_name = sanitize_filename(f["filename"])
            validate_extension(safe_name)
            ctype = f.get("content_type") or mimetypes.guess_type(safe_name)[0] or "application/octet-stream"
            sha = hashlib.sha256(data).hexdigest()
            att_id = secrets.token_hex(12)
            prepared.append((idx, att_id, safe_name, ctype, size, sha, data))

        saved = []
        if not prepared:
            return saved
        tdir = self.attachments_dir / ticket_id
        tdir.mkdir(parents=True, exist_ok=True)
        now = utc_now_iso()
        outcomes: list[att_mod.VerificationOutcome] = []
        for idx, att_id, safe_name, ctype, size, sha, data in prepared:
            relpath = f"{ticket_id}/{att_id}_{safe_name}"
            full_path = (self.attachments_dir / relpath).resolve()
            if self.attachments_dir.resolve() not in full_path.parents:
                raise ValueError("Invalid attachment path")
            full_path.write_bytes(data)
            pre = zip_inspections.get(idx) if zip_inspections else None
            outcome = self._verify_zip_attachment(conn, ticket_id, safe_name, data, now, precomputed=pre)
            log_ver = outcome.status if outcome else ""
            ver_meta_dict = outcome.to_meta() if outcome else {}
            ver_meta_str = json.dumps(ver_meta_dict, ensure_ascii=False) if ver_meta_dict else ""
            if outcome:
                outcomes.append(outcome)
            conn.execute(
                """
                INSERT INTO attachments
                (id, ticket_id, followup_id, orig_filename, stored_relpath, content_type, size_bytes, sha256, created_at, log_verification, verification_meta)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (att_id, ticket_id, followup_id, safe_name, relpath, ctype, size, sha, now, log_ver, ver_meta_str),
            )
            att_item = {
                "id": att_id,
                "filename": safe_name,
                "content_type": ctype,
                "size_bytes": size,
                "sha256": sha,
                "created_at": now,
            }
            if log_ver:
                att_item["log_verification"] = log_ver
                att_item["log_verification_label"] = att_mod.VERIFICATION_LABELS.get(log_ver, log_ver)
                att_item["verification_meta"] = ver_meta_dict
            saved.append(att_item)
        if outcomes:
            ticket_ver, ticket_meta = att_mod.pick_ticket_verification(outcomes)
            if ticket_ver:
                existing = conn.execute(
                    "SELECT log_verification FROM feedbacks WHERE ticket_id = ?", (ticket_id,)
                ).fetchone()
                cur_ver = existing["log_verification"] if existing else ""
                if att_mod.should_replace_ticket_verification(cur_ver, ticket_ver):
                    conn.execute(
                        "UPDATE feedbacks SET log_verification = ?, verification_meta = ? WHERE ticket_id = ?",
                        (ticket_ver, json.dumps(ticket_meta, ensure_ascii=False), ticket_id),
                    )
        return saved

    def create_feedback(self, payload: dict, files: list[dict], client_ip: str) -> dict:
        category = (payload.get("category") or "bug").strip().lower()
        if category not in ALLOWED_CATEGORIES:
            raise ValueError(f"无效的反馈类型：{category}")

        module = (payload.get("module") or "general").strip().lower()
        if module not in ALLOWED_MODULES:
            module = "other"

        title = (payload.get("title") or "").strip()
        if len(title) < 3 or len(title) > 150:
            raise ValueError("标题长度需在 3 到 150 个字符之间")

        description = (payload.get("description") or "").strip()
        if len(description) < 8:
            raise ValueError("问题描述太简短（至少 8 个字符），请补充具体现象")
        if len(description) > 15000:
            description = description[:15000]

        source = (payload.get("source") or "web").strip().lower()
        if source not in ALLOWED_SOURCES:
            source = "api"

        app_version = (payload.get("app_version") or "").strip()[:60]
        os_info = (payload.get("os_info") or "").strip()[:120]
        display_info = (payload.get("display_info") or "").strip()[:160]
        repro_steps = (payload.get("repro_steps") or "").strip()[:8000]
        expected_vs_actual = (payload.get("expected_vs_actual") or "").strip()[:5000]
        self_check_summary = (payload.get("self_check_summary") or "").strip()[:5000]
        log_excerpt = (payload.get("log_excerpt") or "").strip()[:25000]
        contact = (payload.get("contact") or "").strip()[:100]
        agent_meta = payload.get("agent_meta")
        if isinstance(agent_meta, dict):
            agent_meta_str = json.dumps(agent_meta, ensure_ascii=False)[:2000]
        else:
            agent_meta_str = str(agent_meta or "").strip()[:2000]

        now = utc_now_iso()
        lookup_token = secrets.token_urlsafe(12)

        self._validate_attachment_envelope(files)
        zip_inspections = self._preinspect_zip_files(files)
        with self._lock, self._connect() as conn:
            ticket_id = self._gen_ticket_id(conn)
            conn.execute(
                """
                INSERT INTO feedbacks (
                    ticket_id, lookup_token, category, module, title,
                    app_version, os_info, display_info, description,
                    repro_steps, expected_vs_actual, self_check_summary,
                    log_excerpt, contact, source, agent_meta, client_ip,
                    status, priority, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'normal', ?, ?)
                """,
                (
                    ticket_id,
                    lookup_token,
                    category,
                    module,
                    title,
                    app_version,
                    os_info,
                    display_info,
                    description,
                    repro_steps,
                    expected_vs_actual,
                    self_check_summary,
                    log_excerpt,
                    contact,
                    source,
                    agent_meta_str,
                    client_ip[:64],
                    now,
                    now,
                ),
            )
            saved_atts = self._save_attachments(conn, ticket_id, files, zip_inspections=zip_inspections)
            conn.commit()

        return {
            "ticket_id": ticket_id,
            "lookup_token": lookup_token,
            "status": "pending",
            "status_label": ALLOWED_STATUSES["pending"],
            "attachments": saved_atts,
            "created_at": now,
        }

    def get_public_ticket(self, ticket_id: str, token: str) -> dict | None:
        if not TICKET_ID_RE.match(ticket_id) or not token:
            return None
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM feedbacks WHERE ticket_id = ?", (ticket_id,)
            ).fetchone()
            if not row or not hmac.compare_digest(row["lookup_token"], token):
                return None
            atts = conn.execute(
                "SELECT id, orig_filename, content_type, size_bytes, created_at FROM attachments WHERE ticket_id = ? ORDER BY created_at ASC",
                (ticket_id,),
            ).fetchall()
            fups = conn.execute(
                "SELECT id, author_role, message, created_at FROM followups WHERE ticket_id = ? ORDER BY id ASC",
                (ticket_id,),
            ).fetchall()
        return {
            "ticket_id": row["ticket_id"],
            "category": row["category"],
            "category_label": ALLOWED_CATEGORIES.get(row["category"], row["category"]),
            "module": row["module"],
            "module_label": ALLOWED_MODULES.get(row["module"], row["module"]),
            "title": row["title"],
            "app_version": row["app_version"],
            "os_info": row["os_info"],
            "display_info": row["display_info"],
            "description": row["description"],
            "repro_steps": row["repro_steps"],
            "expected_vs_actual": row["expected_vs_actual"],
            "self_check_summary": row["self_check_summary"],
            "source": row["source"],
            "status": row["status"],
            "status_label": ALLOWED_STATUSES.get(row["status"], row["status"]),
            "github_issue_url": row["github_issue_url"],
            "github_issue_number": row["github_issue_number"],
            "public_reply": row["public_reply"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "attachments": [
                {
                    "id": a["id"],
                    "filename": a["orig_filename"],
                    "content_type": a["content_type"],
                    "size_bytes": a["size_bytes"],
                    "created_at": a["created_at"],
                }
                for a in atts
            ],
            "followups": [dict(f) for f in fups],
        }

    def add_followup(
        self, ticket_id: str, token: str, message: str, files: list[dict]
    ) -> dict | None:
        if not TICKET_ID_RE.match(ticket_id) or not token:
            return None
        msg = (message or "").strip()
        if not msg and not files:
            raise ValueError("补充说明和附件不能同时为空")
        if len(msg) > 10000:
            msg = msg[:10000]

        now = utc_now_iso()
        self._validate_attachment_envelope(files)
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT lookup_token FROM feedbacks WHERE ticket_id = ?", (ticket_id,)
            ).fetchone()
            if not row or not hmac.compare_digest(row["lookup_token"], token):
                return None
        zip_inspections = self._preinspect_zip_files(files)
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT lookup_token, status FROM feedbacks WHERE ticket_id = ?", (ticket_id,)
            ).fetchone()
            if not row or not hmac.compare_digest(row["lookup_token"], token):
                return None
            cur = conn.execute(
                "INSERT INTO followups (ticket_id, author_role, message, created_at) VALUES (?, 'user', ?, ?)",
                (ticket_id, msg or "(上传了补充附件)", now),
            )
            fup_id = cur.lastrowid
            saved_atts = self._save_attachments(conn, ticket_id, files, followup_id=fup_id, zip_inspections=zip_inspections)
            new_status = "pending" if row["status"] == "need_info" else row["status"]
            conn.execute(
                "UPDATE feedbacks SET status = ?, updated_at = ? WHERE ticket_id = ?",
                (new_status, now, ticket_id),
            )
            conn.commit()
        return {
            "ok": True,
            "followup_id": fup_id,
            "status": new_status,
            "attachments": saved_atts,
            "created_at": now,
        }

    def admin_stats(self) -> dict:
        with self._connect() as conn:
            by_status = {
                r["status"]: r["cnt"]
                for r in conn.execute(
                    "SELECT status, COUNT(*) AS cnt FROM feedbacks GROUP BY status"
                ).fetchall()
            }
            by_category = {
                r["category"]: r["cnt"]
                for r in conn.execute(
                    "SELECT category, COUNT(*) AS cnt FROM feedbacks GROUP BY category"
                ).fetchall()
            }
            by_source = {
                r["source"]: r["cnt"]
                for r in conn.execute(
                    "SELECT source, COUNT(*) AS cnt FROM feedbacks GROUP BY source"
                ).fetchall()
            }
            att_row = conn.execute(
                "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM attachments"
            ).fetchone()
            by_verification = {
                (r["log_verification"] or "none"): r["cnt"]
                for r in conn.execute(
                    "SELECT log_verification, COUNT(*) AS cnt FROM feedbacks GROUP BY log_verification"
                ).fetchall()
            }
            total = sum(by_status.values())
        return {
            "total": total,
            "by_status": by_status,
            "by_category": by_category,
            "by_source": by_source,
            "by_verification": by_verification,
            "attachments_count": att_row["cnt"],
            "attachments_bytes": att_row["bytes"],
        }

    def admin_list(
        self,
        status: str | None = None,
        category: str | None = None,
        module: str | None = None,
        source: str | None = None,
        log_verification: str | None = None,
        q: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict:
        clauses = []
        params: list = []
        if status and status != "all":
            if "," in status:
                sts = [s.strip() for s in status.split(",") if s.strip()]
                clauses.append(f"f.status IN ({','.join('?' for _ in sts)})")
                params.extend(sts)
            else:
                clauses.append("f.status = ?")
                params.append(status)
        if category and category != "all":
            clauses.append("f.category = ?")
            params.append(category)
        if module and module != "all":
            clauses.append("f.module = ?")
            params.append(module)
        if source and source != "all":
            clauses.append("f.source = ?")
            params.append(source)
        if log_verification and log_verification != "all":
            if log_verification == "none":
                clauses.append("f.log_verification = ''")
            else:
                clauses.append("f.log_verification = ?")
                params.append(log_verification)
        if q:
            like = f"%{q.strip()}%"
            clauses.append(
                "(f.ticket_id LIKE ? OR f.title LIKE ? OR f.description LIKE ? OR f.contact LIKE ? OR f.github_issue_url LIKE ?)"
            )
            params.extend([like, like, like, like, like])

        where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
        limit = max(1, min(int(limit), 200))
        offset = max(0, int(offset))

        with self._connect() as conn:
            total = conn.execute(
                f"SELECT COUNT(*) FROM feedbacks f {where}", params
            ).fetchone()[0]
            rows = conn.execute(
                f"""
                SELECT
                    f.ticket_id, f.category, f.module, f.title, f.app_version,
                    f.os_info, f.display_info, f.contact, f.source,
                    f.status, f.priority, f.github_issue_url, f.github_issue_number,
                    f.public_reply, f.maintainer_note, f.log_verification, f.verification_meta, f.created_at, f.updated_at,
                    substr(f.description, 1, 240) AS description_preview,
                    (SELECT COUNT(*) FROM attachments a WHERE a.ticket_id = f.ticket_id) AS attachment_count,
                    (SELECT COUNT(*) FROM followups fu WHERE fu.ticket_id = f.ticket_id) AS followup_count
                FROM feedbacks f
                {where}
                ORDER BY f.created_at DESC
                LIMIT ? OFFSET ?
                """,
                [*params, limit, offset],
            ).fetchall()

        items = []
        for r in rows:
            item = dict(r)
            item["category_label"] = ALLOWED_CATEGORIES.get(item["category"], item["category"])
            item["module_label"] = ALLOWED_MODULES.get(item["module"], item["module"])
            item["status_label"] = ALLOWED_STATUSES.get(item["status"], item["status"])
            lv = item.get("log_verification") or ""
            item["log_verification_label"] = att_mod.VERIFICATION_LABELS.get(lv, lv) if lv else ""
            item["verification_meta"] = _safe_json_dict(item.get("verification_meta"))
            items.append(item)

        return {"total": total, "limit": limit, "offset": offset, "items": items}

    def admin_get(self, ticket_id: str) -> dict | None:
        if not TICKET_ID_RE.match(ticket_id):
            return None
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM feedbacks WHERE ticket_id = ?", (ticket_id,)
            ).fetchone()
            if not row:
                return None
            atts = conn.execute(
                """
                SELECT id, followup_id, orig_filename, content_type, size_bytes, sha256, created_at, log_verification, verification_meta
                FROM attachments WHERE ticket_id = ? ORDER BY created_at ASC
                """,
                (ticket_id,),
            ).fetchall()
            fups = conn.execute(
                "SELECT id, author_role, message, created_at FROM followups WHERE ticket_id = ? ORDER BY id ASC",
                (ticket_id,),
            ).fetchall()
        data = dict(row)
        data["category_label"] = ALLOWED_CATEGORIES.get(data["category"], data["category"])
        data["module_label"] = ALLOWED_MODULES.get(data["module"], data["module"])
        data["status_label"] = ALLOWED_STATUSES.get(data["status"], data["status"])
        lv = data.get("log_verification") or ""
        data["log_verification_label"] = att_mod.VERIFICATION_LABELS.get(lv, lv) if lv else ""
        data["verification_meta"] = _safe_json_dict(data.get("verification_meta"))
        data["attachments"] = [
            {
                "id": a["id"],
                "followup_id": a["followup_id"],
                "filename": a["orig_filename"],
                "content_type": a["content_type"],
                "size_bytes": a["size_bytes"],
                "sha256": a["sha256"],
                "created_at": a["created_at"],
                "log_verification": a["log_verification"] or "",
                "log_verification_label": att_mod.VERIFICATION_LABELS.get(a["log_verification"], a["log_verification"]) if a["log_verification"] else "",
                "verification_meta": _safe_json_dict(a["verification_meta"]),
            }
            for a in atts
        ]
        data["followups"] = [dict(f) for f in fups]
        return data

    def admin_update(self, ticket_id: str, patch: dict) -> dict | None:
        if not TICKET_ID_RE.match(ticket_id):
            return None
        updates: dict[str, object] = {}
        if "status" in patch and patch["status"] is not None:
            st = str(patch["status"]).strip().lower()
            if st not in ALLOWED_STATUSES:
                raise ValueError(f"Invalid status: {st}")
            updates["status"] = st
        if "priority" in patch and patch["priority"] is not None:
            pr = str(patch["priority"]).strip().lower()
            if pr not in ALLOWED_PRIORITIES:
                raise ValueError(f"Invalid priority: {pr}")
            updates["priority"] = pr
        if "github_issue_url" in patch and patch["github_issue_url"] is not None:
            url = str(patch["github_issue_url"]).strip()[:300]
            updates["github_issue_url"] = url
            if "github_issue_number" not in patch and url:
                m = re.search(r"/issues/(\d+)", url)
                if m:
                    updates["github_issue_number"] = int(m.group(1))
        if "github_issue_number" in patch:
            num = patch["github_issue_number"]
            updates["github_issue_number"] = int(num) if num not in (None, "") else None
        if "maintainer_note" in patch and patch["maintainer_note"] is not None:
            updates["maintainer_note"] = str(patch["maintainer_note"]).strip()[:10000]
        if "public_reply" in patch and patch["public_reply"] is not None:
            updates["public_reply"] = str(patch["public_reply"]).strip()[:5000]

        if not updates:
            return self.admin_get(ticket_id)

        updates["updated_at"] = utc_now_iso()
        cols = ", ".join(f"{k} = ?" for k in updates)
        vals = list(updates.values()) + [ticket_id]

        with self._lock, self._connect() as conn:
            cur = conn.execute(f"UPDATE feedbacks SET {cols} WHERE ticket_id = ?", vals)
            if cur.rowcount == 0:
                return None
            conn.commit()
        return self.admin_get(ticket_id)

    def admin_delete(self, ticket_id: str) -> bool:
        if not TICKET_ID_RE.match(ticket_id):
            return False
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM feedbacks WHERE ticket_id = ?", (ticket_id,))
            if cur.rowcount == 0:
                return False
            conn.commit()
        tdir = (self.attachments_dir / ticket_id).resolve()
        if self.attachments_dir.resolve() in tdir.parents and tdir.exists():
            shutil.rmtree(tdir, ignore_errors=True)
        return True

    def admin_get_attachment(self, att_id: str) -> tuple[dict, Path] | None:
        if not ATT_ID_RE.match(att_id):
            return None
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM attachments WHERE id = ?", (att_id,)).fetchone()
            if not row:
                return None
        fpath = (self.attachments_dir / row["stored_relpath"]).resolve()
        if self.attachments_dir.resolve() not in fpath.parents or not fpath.is_file():
            return None
        return dict(row), fpath


class FeedbackApp:
    def __init__(self, config: dict) -> None:
        self.config = config
        self.admin_token = config["admin_token"].strip()
        self.attest_salt = str(config.get("attest_salt_secret") or "").strip()
        if not self.attest_salt:
            self.attest_salt = derive_attest_salt(self.admin_token)
        self.public_base_url = config["public_base_url"].rstrip("/")
        self.skill_zip_path = Path(config["skill_zip_path"])
        self.store = FeedbackStore(Path(config["data_dir"]))
        self.limiter = RateLimiter()


def make_handler(app: FeedbackApp):
    class Handler(BaseHTTPRequestHandler):
        server_version = "MaaPetitFeedback/1.0"

        def log_message(self, fmt: str, *args) -> None:
            sys.stdout.write(
                f"[{utc_now_iso()}] {self._client_ip()} {self.command} {self.path} -> {fmt % args}\n"
            )
            sys.stdout.flush()

        def _client_ip(self) -> str:
            return resolve_client_ip(
                self.client_address[0],
                self.headers,
                getattr(app, "config", None) or {},
            )

        def _send_json(self, data: dict, status: int = 200) -> None:
            raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(raw)

        def _send_html(self, filename: str, status: int = 200) -> None:
            path = STATIC_DIR / filename
            if not path.is_file():
                self._send_json({"ok": False, "error": "Page not found"}, 404)
                return
            raw = path.read_bytes()
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "SAMEORIGIN")
            self.end_headers()
            self.wfile.write(raw)

        def _require_admin(self) -> bool:
            auth = (self.headers.get("Authorization") or "").strip()
            if auth.startswith("Bearer "):
                tok = auth[7:].strip()
                if tok and hmac.compare_digest(tok, app.admin_token):
                    return True
            self._send_json({"ok": False, "error": "Unauthorized"}, 401)
            return False

        def _read_body(self, max_bytes: int = MAX_TOTAL_BODY_BYTES) -> bytes:
            length_str = self.headers.get("Content-Length")
            if not length_str:
                return b""
            try:
                length = int(length_str)
            except ValueError:
                raise ValueError("Invalid Content-Length")
            if length < 0 or length > max_bytes:
                raise ValueError(f"请求体过大（上限 {max_bytes // (1024 * 1024)} MB）")
            return self.rfile.read(length) if length > 0 else b""

        def _parse_submission(self) -> tuple[dict, list[dict]]:
            ctype = self.headers.get("Content-Type") or ""
            body = self._read_body(MAX_TOTAL_BODY_BYTES)
            if ctype.lower().startswith("multipart/form-data"):
                fields, files = parse_multipart(body, ctype)
                return fields, files
            if ctype.lower().startswith("application/json"):
                try:
                    data = json.loads(body.decode("utf-8"))
                except Exception:
                    raise ValueError("Invalid JSON body")
                if not isinstance(data, dict):
                    raise ValueError("JSON body must be an object")
                files: list[dict] = []
                raw_atts = data.pop("attachments", None) or []
                if isinstance(raw_atts, list):
                    for item in raw_atts:
                        if not isinstance(item, dict):
                            continue
                        b64 = item.get("content_base64") or ""
                        fname = item.get("filename") or "attachment.bin"
                        if not b64:
                            continue
                        try:
                            raw_bytes = base64.b64decode(b64, validate=True)
                        except Exception:
                            raise ValueError(f"附件 `{fname}` 的 base64 编码无效")
                        files.append(
                            {
                                "field": "attachments",
                                "filename": fname,
                                "content_type": item.get("content_type")
                                or mimetypes.guess_type(fname)[0]
                                or "application/octet-stream",
                                "data": raw_bytes,
                            }
                        )
                return data, files
            raise ValueError("请使用 multipart/form-data 或 application/json 提交")

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if path in ("/", "/index.html"):
                return self._send_html("index.html")
            if path in ("/skill", "/skill/"):
                return self._send_html("skill.html")
            if path.startswith("/skill/maapetit-feedback.zip"):
                zpath = app.skill_zip_path
                if not zpath.is_file():
                    return self._send_json({"ok": False, "error": "Skill package not built yet"}, 404)
                raw = zpath.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Disposition", 'attachment; filename="maapetit-feedback.zip"')
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(raw)
                return
            if path.startswith("/skill/SKILL.md") or path.startswith("/skill/submit_feedback.py"):
                fname = "SKILL.md" if path.startswith("/skill/SKILL.md") else "submit_feedback.py"
                fpath = app.skill_zip_path.parent / fname
                if not fpath.is_file():
                    return self._send_json({"ok": False, "error": "File not found"}, 404)
                raw = fpath.read_bytes()
                ctype = "text/markdown; charset=utf-8" if fname.endswith(".md") else "text/x-python; charset=utf-8"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(raw)
                return
            if path.startswith("/t/"):
                return self._send_html("ticket.html")
            if path in ("/admin", "/admin/"):
                return self._send_html("admin.html")

            if path == "/api/v1/health":
                return self._send_json({"ok": True, "service": "maapetit-feedback", "time": utc_now_iso()})

            if path == "/api/v1/meta":
                return self._send_json(
                    {
                        "ok": True,
                        "service": "maapetit-feedback",
                        "public_base_url": app.public_base_url,
                        "categories": ALLOWED_CATEGORIES,
                        "modules": ALLOWED_MODULES,
                        "statuses": ALLOWED_STATUSES,
                        "verification_labels": att_mod.VERIFICATION_LABELS,
                        "limits": {
                            "max_files": MAX_FILES_PER_SUBMISSION,
                            "max_single_file_bytes": MAX_SINGLE_FILE_BYTES,
                            "max_total_bytes": MAX_TOTAL_BODY_BYTES,
                            "allowed_extensions": sorted(ALLOWED_EXTENSIONS),
                        },
                        "skill_download_url": f"{app.public_base_url}/skill/maapetit-feedback.zip",
                    }
                )

            if path.startswith("/api/v1/feedback/"):
                tid = path[len("/api/v1/feedback/") :].strip("/")
                token = (qs.get("token") or [""])[0].strip()
                ticket = app.store.get_public_ticket(tid, token)
                if not ticket:
                    return self._send_json({"ok": False, "error": "未找到对应反馈或凭证无效"}, 404)
                return self._send_json({"ok": True, "ticket": ticket})

            # Admin endpoints
            if path == "/api/v1/admin/stats":
                if not self._require_admin():
                    return
                return self._send_json({"ok": True, "stats": app.store.admin_stats()})

            if path.startswith("/api/v1/admin/attest/"):
                if not self._require_admin():
                    return
                code = path[len("/api/v1/admin/attest/") :].strip("/")
                rec = app.store.get_attestation(code)
                if not rec:
                    return self._send_json({"ok": False, "error": "Attestation not found"}, 404)
                return self._send_json({"ok": True, "attestation": att_mod.sanitize_attestation_record(rec)})

            if path == "/api/v1/admin/feedbacks":
                if not self._require_admin():
                    return
                res = app.store.admin_list(
                    status=(qs.get("status") or [None])[0],
                    category=(qs.get("category") or [None])[0],
                    module=(qs.get("module") or [None])[0],
                    source=(qs.get("source") or [None])[0],
                    log_verification=(qs.get("log_verification") or [None])[0],
                    q=(qs.get("q") or [None])[0],
                    limit=int((qs.get("limit") or ["50"])[0]),
                    offset=int((qs.get("offset") or ["0"])[0]),
                )
                return self._send_json({"ok": True, **res})

            if path.startswith("/api/v1/admin/feedbacks/"):
                if not self._require_admin():
                    return
                tid = path[len("/api/v1/admin/feedbacks/") :].strip("/")
                item = app.store.admin_get(tid)
                if not item:
                    return self._send_json({"ok": False, "error": "Ticket not found"}, 404)
                item["status_url"] = (
                    f"{app.public_base_url}/t/{item['ticket_id']}?token={item['lookup_token']}"
                )
                return self._send_json({"ok": True, "ticket": item})

            if path.startswith("/api/v1/admin/attachments/"):
                if not self._require_admin():
                    return
                att_id = path[len("/api/v1/admin/attachments/") :].strip("/")
                found = app.store.admin_get_attachment(att_id)
                if not found:
                    return self._send_json({"ok": False, "error": "Attachment not found"}, 404)
                meta, fpath = found
                raw = fpath.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", meta["content_type"] or "application/octet-stream")
                disp_name = urllib.parse.quote(meta["orig_filename"])
                self.send_header(
                    "Content-Disposition",
                    f"inline; filename*=UTF-8''{disp_name}",
                )
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("X-Attachment-SHA256", meta["sha256"])
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Cache-Control", "private, max-age=3600")
                self.end_headers()
                self.wfile.write(raw)
                return

            self._send_json({"ok": False, "error": "Not found"}, 404)

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)
            ip = self._client_ip()

            if path == "/api/v1/attest":
                if not app.limiter.check_and_hit(f"att1h:{ip}", 10, 3600) or not app.limiter.check_and_hit(
                    "att1h:global", 1000, 3600
                ):
                    return self._send_json({"ok": False, "error": "请求过于频繁，请稍后再试"}, 429)
                try:
                    raw = self._read_body(16 * 1024)
                    body = json.loads(raw.decode("utf-8"))
                    if not isinstance(body, dict):
                        raise ValueError("JSON body must be an object")
                    issued = app.store.issue_attestation(
                        digest=str(body.get("digest") or ""),
                        client_version=str(body.get("client_version") or ""),
                        integrity_state=str(body.get("integrity_state") or ""),
                        ip_hash=att_mod.hash_ip(ip, app.attest_salt),
                    )
                except ValueError as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)
                except Exception as e:
                    sys.stderr.write(f"[{utc_now_iso()}] issue_attestation error: {e!r}\n")
                    return self._send_json({"ok": False, "error": "签发失败"}, 500)
                return self._send_json({"ok": True, **issued}, HTTPStatus.CREATED)

            if path == "/api/v1/admin/attest/inspect":
                if not self._require_admin():
                    return
                try:
                    ctype = (self.headers.get("Content-Type") or "").lower()
                    if ctype.startswith("application/zip") or ctype.startswith("application/octet-stream"):
                        zip_bytes = self._read_body(MAX_SINGLE_FILE_BYTES)
                    else:
                        _, files = self._parse_submission()
                        if not files:
                            raise ValueError("请上传待核验的 ZIP 文件")
                        zip_bytes = files[0]["data"]
                    if len(zip_bytes) > MAX_SINGLE_FILE_BYTES:
                        raise ValueError("ZIP 文件超过上限")
                    result = app.store.inspect_zip_admin(zip_bytes)
                except ValueError as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)
                except Exception as e:
                    sys.stderr.write(f"[{utc_now_iso()}] inspect_zip_admin error: {e!r}\n")
                    return self._send_json({"ok": False, "error": "解析失败"}, 500)
                return self._send_json({"ok": True, "inspection": result})

            if path == "/api/v1/feedback":
                if not app.limiter.check_and_hit(f"sub10m:{ip}", 8, 600) or not app.limiter.check_and_hit(
                    f"sub24h:{ip}", 25, 86400
                ):
                    return self._send_json(
                        {"ok": False, "error": "提交过于频繁，请稍后再试"}, 429
                    )
                try:
                    fields, files = self._parse_submission()
                    if (fields.get("website") or "").strip():
                        return self._send_json({"ok": False, "error": "Rejected"}, 400)
                    created = app.store.create_feedback(fields, files, ip)
                except ValueError as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)
                except Exception as e:
                    sys.stderr.write(f"[{utc_now_iso()}] create_feedback error: {e!r}\n")
                    return self._send_json({"ok": False, "error": "服务器处理失败，请稍后重试"}, 500)

                status_url = (
                    f"{app.public_base_url}/t/{created['ticket_id']}?token={created['lookup_token']}"
                )
                return self._send_json(
                    {
                        "ok": True,
                        **created,
                        "status_url": status_url,
                    },
                    HTTPStatus.CREATED,
                )

            m = re.match(r"^/api/v1/feedback/(FB-\d{8}-[A-Z0-9]{4,8})/followup$", path)
            if m:
                if not app.limiter.check_and_hit(f"fup1h:{ip}", 20, 3600):
                    return self._send_json({"ok": False, "error": "操作过于频繁，请稍后再试"}, 429)
                tid = m.group(1)
                token = (qs.get("token") or [""])[0].strip()
                try:
                    fields, files = self._parse_submission()
                    if not token:
                        token = (fields.get("token") or "").strip()
                    res = app.store.add_followup(tid, token, fields.get("message", ""), files)
                except ValueError as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)
                if not res:
                    return self._send_json({"ok": False, "error": "反馈不存在或凭证无效"}, 404)
                return self._send_json(res, 201)

            self._send_json({"ok": False, "error": "Not found"}, 404)

        def do_PATCH(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            if path.startswith("/api/v1/admin/feedbacks/"):
                if not self._require_admin():
                    return
                tid = path[len("/api/v1/admin/feedbacks/") :].strip("/")
                try:
                    body = self._read_body(1024 * 1024)
                    patch = json.loads(body.decode("utf-8"))
                    if not isinstance(patch, dict):
                        raise ValueError("JSON body must be an object")
                    updated = app.store.admin_update(tid, patch)
                except ValueError as e:
                    return self._send_json({"ok": False, "error": str(e)}, 400)
                if not updated:
                    return self._send_json({"ok": False, "error": "Ticket not found"}, 404)
                return self._send_json({"ok": True, "ticket": updated})
            self._send_json({"ok": False, "error": "Not found"}, 404)

        def do_DELETE(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            if path.startswith("/api/v1/admin/feedbacks/"):
                if not self._require_admin():
                    return
                tid = path[len("/api/v1/admin/feedbacks/") :].strip("/")
                if not app.store.admin_delete(tid):
                    return self._send_json({"ok": False, "error": "Ticket not found"}, 404)
                return self._send_json({"ok": True, "deleted": tid})
            self._send_json({"ok": False, "error": "Not found"}, 404)

    return Handler


def main() -> None:
    cfg_path = Path(
        sys.argv[1] if len(sys.argv) > 1 else os.environ.get("FEEDBACK_CONFIG", "/etc/maapetit-feedback/config.json")
    )
    config = load_config(cfg_path)
    app = FeedbackApp(config)
    server = ThreadingHTTPServer((config["host"], int(config["port"])), make_handler(app))
    server.daemon_threads = True
    print(f"[{utc_now_iso()}] MaaPetit Feedback listening on http://{config['host']}:{config['port']}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
