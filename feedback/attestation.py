"""Stateless-format ZIP bundle inspection and attestation verification for MaaPetit Feedback.

Uses Python 3 standard library only. Enforces hard streaming byte limits while
computing deterministic per-entry SHA-256 fingerprints.
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import hashlib
import io
import struct
import json
from pathlib import PurePosixPath
import re
import secrets
from typing import Any
import zipfile

ATTESTATION_TTL_SECONDS = 24 * 3600
ATTESTATION_RETENTION_SECONDS = 7 * 24 * 3600

MAX_ZIP_ENTRIES = 200
MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024  # 64 MiB hard actual read limit
MAX_ZIP_CENTRAL_DIRECTORY_BYTES = 256 * 1024  # bounds zipfile memory before parsing
MAX_CONTROL_ENTRY_BYTES = 64 * 1024  # 64 KiB for export-manifest.txt / attestation.json
STREAM_CHUNK_BYTES = 64 * 1024

MANIFEST_FILENAME = "export-manifest.txt"
ATTESTATION_FILENAME = "attestation.json"

CODE_RE = re.compile(r"^MPA-[A-F0-9]{5}-[A-F0-9]{5}$")
DIGEST_RE = re.compile(r"^[a-f0-9]{64}$")

VERIFICATION_LABELS: dict[str, str] = {
    "verified": "已验证",
    "expired": "已过期",
    "reused": "重复使用",
    "unattested": "未验证",
    "not_client_bundle": "非客户端导出包",
    "fingerprint_mismatch": "导出后被改动",
}

CONTENT_STATUS_LABELS: dict[str, str] = {
    "ok": "自洽",
    "externally_modified": "被外部改动",
    "unmanaged": "无锚点",
}

# Priority order when aggregating multiple attachments onto a single ticket.
_TICKET_PRIORITY: dict[str, int] = {
    "fingerprint_mismatch": 7,
    "verified": 6,
    "expired": 4,
    "reused": 3,
    "unattested": 2,
    "not_client_bundle": 1,
}


def sanitize_attestation_record(record: dict[str, Any] | None) -> dict[str, Any] | None:
    """Strip internal/sensitive fields (ip_hash) before returning an attestation record."""
    if not record:
        return None
    return {k: v for k, v in record.items() if k != "ip_hash"}


def utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


def format_iso(dt: datetime) -> str:
    return utc_now(dt).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(value: str) -> datetime | None:
    if not value:
        return None
    try:
        cleaned = value.strip()
        if cleaned.endswith("Z"):
            cleaned = cleaned[:-1] + "+00:00"
        return datetime.fromisoformat(cleaned).astimezone(timezone.utc)
    except ValueError:
        return None


def compute_expires_at(now: datetime | None = None) -> str:
    return format_iso(utc_now(now) + timedelta(seconds=ATTESTATION_TTL_SECONDS))


def compute_retention_cutoff(now: datetime | None = None) -> str:
    return format_iso(utc_now(now) - timedelta(seconds=ATTESTATION_RETENTION_SECONDS))


def generate_code() -> str:
    raw = secrets.token_hex(5).upper()
    return f"MPA-{raw[:5]}-{raw[5:]}"


def hash_ip(ip: str, secret: str = "", now: datetime | None = None) -> str:
    """Daily-salted SHA-256 IP hash (rotates daily in UTC; never stores plaintext IP)."""
    day = (now or utc_now()).astimezone(timezone.utc).strftime("%Y-%m-%d")
    daily_salt = hashlib.sha256(f"maapetit-ip-salt:{day}:{secret}".encode("utf-8")).hexdigest()
    return hashlib.sha256(f"{daily_salt}:{ip.strip()}".encode("utf-8")).hexdigest()[:32]


def _normalize_digest_entry_name(raw_name: str) -> str:
    name = raw_name.replace("\\", "/")
    while name.startswith("./") or name.startswith("/"):
        name = name[2:] if name.startswith("./") else name[1:]
    return name


def compute_bundle_digest(entries: list[tuple[str, str]]) -> str:
    """Deterministic bundle fingerprint shared across Rust client and Python server.

    Rules:
    - Normalize backslashes to `/` and strip leading `./` or `/`
    - Skip empty names, directory entries ending with `/`, and `attestation.json`
    - Sort file entries by UTF-8 bytes of their archive path (`/` separator)
    - Feed `<name>\\n<sha256_lower>\\n` per entry into SHA-256
    """
    filtered: list[tuple[str, str]] = []
    for raw_name, sha in entries:
        name = _normalize_digest_entry_name(raw_name)
        if not name or name.endswith("/") or name == ATTESTATION_FILENAME:
            continue
        filtered.append((name, sha.lower()))
    filtered.sort(key=lambda item: item[0].encode("utf-8"))
    hasher = hashlib.sha256()
    for name, sha in filtered:
        hasher.update(name.encode("utf-8"))
        hasher.update(b"\n")
        hasher.update(sha.encode("ascii"))
        hasher.update(b"\n")
    return hasher.hexdigest()


def _is_unsafe_archive_path(name: str) -> bool:
    if not name or "\\" in name or name.startswith("/"):
        return True
    raw_segments = name.rstrip("/").split("/")
    if any(seg in ("", ".", "..") for seg in raw_segments):
        return True
    parts = PurePosixPath(name).parts
    if not parts:
        return True
    if ":" in parts[0]:
        return True
    return any(part in ("..", ".", "") for part in parts)


def parse_manifest_signals(manifest_text: str) -> dict[str, Any]:
    """Extract structured reconciliation and content-anchor signals from export-manifest.txt."""
    run_id = ""
    task_id = ""
    integrity_status = ""
    client_version = ""
    anchor_counts = {"ok": 0, "externally_modified": 0, "unmanaged": 0}
    anchor_files: list[dict[str, str]] = []
    section = ""

    for raw_line in manifest_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].strip().lower()
            continue
        if ":" not in line:
            continue
        key, val = [part.strip() for part in line.split(":", 1)]
        low_key = key.lower()
        if section == "client context":
            if low_key == "run-id":
                run_id = val[:128]
            elif low_key == "task-id":
                task_id = val[:128]
            elif low_key == "client version" and not client_version:
                client_version = val[:64]
        elif section == "environment" and low_key == "client" and not client_version:
            client_version = val[:64]
        elif section == "integrity" and low_key == "status":
            integrity_status = val[:64]
        elif section == "content anchors":
            status = val.split()[0].lower() if val else ""
            if status in anchor_counts:
                anchor_counts[status] += 1
                if len(anchor_files) < 50:
                    anchor_files.append({"file": key[:160], "status": status})

    if anchor_counts["externally_modified"] > 0:
        content_status = "externally_modified"
    elif anchor_counts["ok"] > 0:
        content_status = "ok"
    else:
        content_status = "unmanaged"

    return {
        "run_id": run_id,
        "task_id": task_id,
        "integrity_status": integrity_status,
        "client_version": client_version,
        "content_status": content_status,
        "content_status_label": CONTENT_STATUS_LABELS[content_status],
        "anchor_counts": anchor_counts,
        "anchor_files": anchor_files,
    }


@dataclass(frozen=True)
class ZipInspection:
    status_override: str | None = None
    reason: str = ""
    entry_count: int = 0
    total_uncompressed_bytes: int = 0
    computed_digest: str = ""
    attestation: dict[str, Any] | None = None
    manifest_signals: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class VerificationOutcome:
    status: str
    reason: str = ""
    code: str = ""
    digest: str = ""
    reused_from_ticket_id: str = ""
    should_mark_used: bool = False
    record: dict[str, Any] | None = None
    manifest_signals: dict[str, Any] = field(default_factory=dict)

    def public_record(self) -> dict[str, Any] | None:
        """Return attestation record with internal fields (ip_hash) stripped."""
        if not self.record:
            return None
        return sanitize_attestation_record(self.record)

    def to_meta(self) -> dict[str, Any]:
        meta: dict[str, Any] = {
            "status": self.status,
            "status_label": VERIFICATION_LABELS.get(self.status, self.status),
        }
        if self.reason:
            meta["reason"] = self.reason
        if self.code:
            meta["code"] = self.code
        if self.digest:
            meta["digest"] = self.digest
        if self.reused_from_ticket_id:
            meta["reused_from_ticket_id"] = self.reused_from_ticket_id
        if self.record:
            meta["client_version"] = self.record.get("client_version", "")
            meta["integrity_state"] = self.record.get("integrity_state", "")
            meta["issued_at"] = self.record.get("created_at", "")
            meta["expires_at"] = self.record.get("expires_at", "")
        if self.manifest_signals:
            meta["content_status"] = self.manifest_signals.get("content_status", "unmanaged")
            meta["content_status_label"] = self.manifest_signals.get(
                "content_status_label", CONTENT_STATUS_LABELS["unmanaged"]
            )
            if self.manifest_signals.get("run_id"):
                meta["run_id"] = self.manifest_signals["run_id"]
            if self.manifest_signals.get("task_id"):
                meta["task_id"] = self.manifest_signals["task_id"]
            if self.manifest_signals.get("anchor_counts"):
                meta["anchor_counts"] = self.manifest_signals["anchor_counts"]
        return meta


EOCD_SIG = b"PK" + bytes((5, 6))
CENTRAL_SIG = b"PK" + bytes((1, 2))
ZIP64_EOCD_SIG = b"PK" + bytes((6, 6))
ZIP64_LOCATOR_SIG = b"PK" + bytes((6, 7))


def _eocd_summary(zip_bytes: bytes) -> tuple[int, int, int] | None:
    """Return (declared entries, directory size, directory offset) from the last EOCD.

    zipfile's own reader picks the last end-of-central-directory record and does
    not validate the comment length, so a strict scan here can be bypassed by
    appending a decoy record. Mirror that choice, then bound the directory with a
    raw header walk before ever constructing ZipFile.
    """
    pos = zip_bytes.rfind(EOCD_SIG)
    if pos < 0 or pos + 22 > len(zip_bytes):
        return None
    return (
        struct.unpack_from("<H", zip_bytes, pos + 10)[0],
        struct.unpack_from("<I", zip_bytes, pos + 12)[0],
        struct.unpack_from("<I", zip_bytes, pos + 16)[0],
    )


def _has_zip64_directory(zip_bytes: bytes) -> bool:
    """Reject ZIP64 archives: zipfile would trust their 64-bit counts over the classic EOCD."""
    pos = zip_bytes.rfind(EOCD_SIG)
    if pos < 0:
        return False
    if pos >= 20 and zip_bytes[pos - 20 : pos - 16] == ZIP64_LOCATOR_SIG:
        return True
    return zip_bytes.rfind(ZIP64_EOCD_SIG, 0, pos) >= 0


def _count_central_entries(zip_bytes: bytes, offset_cd: int) -> int | None:
    """Walk central-directory headers without building one object per entry."""
    pos = offset_cd
    limit = len(zip_bytes)
    count = 0
    while count <= MAX_ZIP_ENTRIES:
        if pos >= limit or zip_bytes[pos:pos + 4] == EOCD_SIG:
            break
        if pos + 46 > limit or zip_bytes[pos:pos + 4] != CENTRAL_SIG:
            return None
        name_len, extra_len, comment_len = struct.unpack_from("<HHH", zip_bytes, pos + 28)
        pos += 46 + name_len + extra_len + comment_len
        count += 1
    return count


def inspect_zip_bytes(zip_bytes: bytes) -> ZipInspection:
    """Safely inspect a candidate ZIP bundle with hard streaming read limits."""
    eocd = _eocd_summary(zip_bytes)
    if eocd is None:
        return ZipInspection(status_override="not_client_bundle", reason="invalid_zip")
    if _has_zip64_directory(zip_bytes):
        return ZipInspection(status_override="not_client_bundle", reason="zip64_unsupported")
    eocd_count, directory_bytes, directory_offset = eocd
    if (
        eocd_count == 0xFFFF
        or directory_bytes == 0xFFFFFFFF
        or directory_offset == 0xFFFFFFFF
    ):
        return ZipInspection(
            status_override="not_client_bundle",
            reason="zip64_unsupported",
            entry_count=eocd_count,
        )
    if eocd_count > MAX_ZIP_ENTRIES:
        return ZipInspection(
            status_override="not_client_bundle",
            reason="too_many_entries",
            entry_count=eocd_count,
        )
    if directory_bytes > MAX_ZIP_CENTRAL_DIRECTORY_BYTES:
        return ZipInspection(
            status_override="not_client_bundle",
            reason="central_directory_too_large",
            entry_count=eocd_count,
        )
    eocd_pos = zip_bytes.rfind(EOCD_SIG)
    if directory_offset + directory_bytes != eocd_pos:
        return ZipInspection(
            status_override="not_client_bundle",
            reason="invalid_central_directory",
            entry_count=0,
        )
    scanned = _count_central_entries(zip_bytes, directory_offset)
    if scanned is None or scanned != eocd_count or scanned > MAX_ZIP_ENTRIES:
        return ZipInspection(
            status_override="not_client_bundle",
            reason="invalid_central_directory",
            entry_count=scanned or 0,
        )
    try:
        zf_ctx = zipfile.ZipFile(io.BytesIO(zip_bytes), "r")
    except Exception:
        return ZipInspection(status_override="not_client_bundle", reason="invalid_zip")

    with zf_ctx as zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            return ZipInspection(
                status_override="not_client_bundle",
                reason="too_many_entries",
                entry_count=len(infos),
            )

        file_infos: list[zipfile.ZipInfo] = []
        seen_names: set[str] = set()
        seen_lower: set[str] = set()
        has_manifest = False

        for info in infos:
            if info.is_dir():
                continue
            name = info.filename
            if _is_unsafe_archive_path(name):
                return ZipInspection(
                    status_override="unattested",
                    reason="unsafe_entry_path",
                    entry_count=len(infos),
                )
            lower_name = name.lower()
            if name in seen_names or lower_name in seen_lower:
                return ZipInspection(
                    status_override="unattested",
                    reason="duplicate_entry_name",
                    entry_count=len(infos),
                )
            seen_names.add(name)
            seen_lower.add(lower_name)
            if name == MANIFEST_FILENAME:
                has_manifest = True
            file_infos.append(info)

        if not has_manifest:
            return ZipInspection(
                status_override="not_client_bundle",
                reason="missing_manifest",
                entry_count=len(file_infos),
            )

        total_bytes = 0
        entry_hashes: list[tuple[str, str]] = []
        manifest_text = ""
        attestation_payload: dict[str, Any] | None = None

        try:
            for info in file_infos:
                name = info.filename
                is_control = name in (MANIFEST_FILENAME, ATTESTATION_FILENAME)
                entry_hasher = hashlib.sha256()
                entry_buf = bytearray() if is_control else None
                entry_bytes = 0

                with zf.open(info, "r") as stream:
                    while True:
                        remaining = MAX_ZIP_UNCOMPRESSED_BYTES - total_bytes + 1
                        chunk = stream.read(min(STREAM_CHUNK_BYTES, remaining))
                        if not chunk:
                            break
                        entry_bytes += len(chunk)
                        total_bytes += len(chunk)
                        if total_bytes > MAX_ZIP_UNCOMPRESSED_BYTES:
                            return ZipInspection(
                                status_override="unattested",
                                reason="uncompressed_limit_exceeded",
                                entry_count=len(file_infos),
                                total_uncompressed_bytes=total_bytes,
                            )
                        if is_control and entry_bytes > MAX_CONTROL_ENTRY_BYTES:
                            return ZipInspection(
                                status_override="unattested",
                                reason="control_entry_too_large",
                                entry_count=len(file_infos),
                                total_uncompressed_bytes=total_bytes,
                            )
                        if entry_buf is not None:
                            entry_buf.extend(chunk)
                        if name != ATTESTATION_FILENAME:
                            entry_hasher.update(chunk)

                if name == MANIFEST_FILENAME and entry_buf is not None:
                    manifest_text = entry_buf.decode("utf-8", errors="replace")
                elif name == ATTESTATION_FILENAME and entry_buf is not None:
                    try:
                        parsed = json.loads(entry_buf.decode("utf-8"))
                        if isinstance(parsed, dict):
                            attestation_payload = parsed
                    except Exception:
                        attestation_payload = None

                if name != ATTESTATION_FILENAME:
                    entry_hashes.append((name, entry_hasher.hexdigest()))
        except Exception:
            return ZipInspection(
                status_override="unattested",
                reason="zip_read_error",
                entry_count=len(file_infos),
                total_uncompressed_bytes=total_bytes,
            )

        return ZipInspection(
            entry_count=len(file_infos),
            total_uncompressed_bytes=total_bytes,
            computed_digest=compute_bundle_digest(entry_hashes),
            attestation=attestation_payload,
            manifest_signals=parse_manifest_signals(manifest_text),
        )


def evaluate_verification(
    inspection: ZipInspection,
    lookup_record: Callable[[str], dict[str, Any] | None],
    *,
    ticket_id: str | None = None,
    is_admin_inspect: bool = False,
    now: datetime | None = None,
) -> VerificationOutcome:
    """Evaluate bundle verification status strictly following the v2 precedence rules."""
    if inspection.status_override:
        return VerificationOutcome(
            status=inspection.status_override,
            reason=inspection.reason,
            manifest_signals=inspection.manifest_signals,
        )

    att = inspection.attestation
    raw_code = str(att.get("code") or "").strip().upper() if isinstance(att, dict) else ""
    if not raw_code or not CODE_RE.match(raw_code):
        return VerificationOutcome(
            status="unattested",
            reason="missing_or_invalid_code",
            digest=inspection.computed_digest,
            manifest_signals=inspection.manifest_signals,
        )

    record = lookup_record(raw_code)
    if not record:
        return VerificationOutcome(
            status="unattested",
            reason="code_not_found",
            code=raw_code,
            digest=inspection.computed_digest,
            manifest_signals=inspection.manifest_signals,
        )

    if inspection.computed_digest != record.get("digest", ""):
        return VerificationOutcome(
            status="fingerprint_mismatch",
            reason="digest_mismatch",
            code=raw_code,
            digest=inspection.computed_digest,
            record=record,
            manifest_signals=inspection.manifest_signals,
        )

    if record.get("state") == "used":
        prev_tid = str(record.get("ticket_id") or "")
        if (ticket_id and prev_tid == ticket_id) or is_admin_inspect:
            return VerificationOutcome(
                status="verified",
                reason="already_used_in_ticket" if is_admin_inspect else "same_ticket_followup",
                code=raw_code,
                digest=inspection.computed_digest,
                reused_from_ticket_id=prev_tid if is_admin_inspect and prev_tid else "",
                record=record,
                manifest_signals=inspection.manifest_signals,
            )
        return VerificationOutcome(
            status="reused",
            reason="already_used_by_other_ticket",
            code=raw_code,
            digest=inspection.computed_digest,
            reused_from_ticket_id=prev_tid,
            record=record,
            manifest_signals=inspection.manifest_signals,
        )

    expires_at = parse_iso(str(record.get("expires_at") or ""))
    if expires_at is None or utc_now(now) > expires_at:
        return VerificationOutcome(
            status="expired",
            reason="missing_or_invalid_expiry" if expires_at is None else "code_expired",
            code=raw_code,
            digest=inspection.computed_digest,
            should_mark_used=False,
            record=record,
            manifest_signals=inspection.manifest_signals,
        )

    return VerificationOutcome(
        status="verified",
        code=raw_code,
        digest=inspection.computed_digest,
        should_mark_used=True,
        record=record,
        manifest_signals=inspection.manifest_signals,
    )


def pick_ticket_verification(outcomes: list[VerificationOutcome]) -> tuple[str, dict[str, Any]]:
    """Choose the primary verification status for a ticket across its attachments."""
    if not outcomes:
        return "", {}
    best = max(outcomes, key=lambda item: _TICKET_PRIORITY.get(item.status, 0))
    return best.status, best.to_meta()


def should_replace_ticket_verification(current: str, candidate: str) -> bool:
    if not candidate:
        return False
    if not current:
        return True
    # A tampering signal must never be softened by a later clean attachment.
    if current == "fingerprint_mismatch":
        return candidate == "fingerprint_mismatch"
    return _TICKET_PRIORITY.get(candidate, 0) >= _TICKET_PRIORITY.get(current, 0)
