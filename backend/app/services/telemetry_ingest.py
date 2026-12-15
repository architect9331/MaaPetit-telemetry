"""Incremental JSONL telemetry ingestion and anonymous-client salt persistence."""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
import json
import logging
import os
from pathlib import Path
import re
import secrets
import tempfile
from typing import Any, Callable

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import hmac_anon_client, sha256_hex
from app.db.base import utcnow
from app.db.models import TelemetryEvent, TelemetryIngestCheckpoint
from app.services.github_service import normalize_version
from app.services.telemetry_common import (
    NOISE_ACTIONS,
    _fmt_day_from_stem,
    _is_valid_day,
    _parse_ts,
    _safe_float,
    _sanitize_json_value,
    _server_day_for_file,
)

try:  # POSIX advisory locking; absent on Windows.
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX fallback
    fcntl = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)

# Fallback domain salt when no writable persistent salt store is available.
# The persistent per-install salt lives in <data_dir>/anon_client_salt and is
# independent of session_secret: rotating the session secret must not rehash
# every client and break cross-batch unique-client dedup.
_ANON_CLIENT_SALT = "maapetit-telemetry-anon-client-v3"
_ANON_SALT_CACHE: dict[str, str] = {}

_SALT_RE = re.compile(r"^[\x21-\x7e]{16,256}$")


def _read_salt_file(path: Path) -> str:
    """Return the stored salt when it is present and structurally valid.

    Empty (0-byte from a crashed write) and corrupted/binary files are treated
    as absent so the caller can atomically regenerate and replace them.
    """
    try:
        raw_bytes = path.read_bytes()
        raw = raw_bytes.decode("utf-8").strip()
    except (OSError, UnicodeDecodeError):
        return ""
    if not _SALT_RE.match(raw):
        return ""
    return raw


@contextmanager
def _salt_file_lock(path: Path):
    """Serialize salt creation across concurrent workers/processes."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(f".{path.name}.lock")
    handle = open(lock_path, "a+b")
    try:
        if fcntl is not None:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        yield
    finally:
        if fcntl is not None:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        handle.close()


def _write_salt_atomic(path: Path, salt: str) -> None:
    """Write the salt to a temp file and atomically publish it via os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
    )
    try:
        try:
            os.fchmod(fd, 0o600)
        except (AttributeError, OSError):
            pass
        data = salt.encode("ascii")
        written = 0
        while written < len(data):
            written += os.write(fd, data[written:])
        try:
            os.fsync(fd)
        except OSError:
            pass
        os.close(fd)
        fd = -1
        os.replace(tmp_name, path)
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            os.unlink(tmp_name)
        except OSError:
            pass


def _persist_anon_client_salt(settings: Settings) -> str:
    """Return the per-install anonymous-client HMAC salt, persisting it on first use.

    Blocking filesystem work is intentionally isolated here so async callers can
    invoke it through ``asyncio.to_thread``. Creation is serialized with a file
    lock and published atomically, making a crashed/0-byte or corrupted salt file
    self-healing instead of permanently degrading to the public fallback salt.
    """
    try:
        path = Path(settings.data_dir) / "anon_client_salt"
    except Exception as exc:
        logger.warning("anon_client_salt_path_invalid err=%s; using fallback salt", exc)
        return _ANON_CLIENT_SALT
    key = str(path)
    cached = _ANON_SALT_CACHE.get(key)
    if cached:
        return cached

    salt = _read_salt_file(path)
    if salt:
        _ANON_SALT_CACHE[key] = salt
        return salt

    candidate = secrets.token_hex(32)
    try:
        with _salt_file_lock(path):
            # Another worker may have written a valid salt while we waited.
            salt = _read_salt_file(path)
            if salt:
                _ANON_SALT_CACHE[key] = salt
                return salt
            if path.exists():
                logger.warning(
                    "anon_client_salt_corrupt_or_empty path=%s; regenerating", path
                )
            _write_salt_atomic(path, candidate)
        _ANON_SALT_CACHE[key] = candidate
        return candidate
    except OSError as exc:
        # A concurrent writer may have succeeded just before our failure.
        salt = _read_salt_file(path)
        if salt:
            _ANON_SALT_CACHE[key] = salt
            return salt
        logger.warning(
            "anon_client_salt_unavailable path=%s err=%s; using fallback salt", path, exc
        )
        return _ANON_CLIENT_SALT


# Rows / hashes per statement: keeps `IN (...)` and multi-row INSERT far below
# PostgreSQL's 32767 bind-parameter ceiling.
_INGEST_CHUNK = 500


def _is_pg(db: AsyncSession) -> bool:
    bind = db.get_bind()
    return bind is not None and bind.dialect.name == "postgresql"


def _line_is_complete(raw: bytes, line: str) -> bool:
    """True when a line can be safely consumed and the offset advanced past it.

    A trailing fragment without `\\n` is still being flushed by the writer. It is
    only accepted if it already parses as a complete JSON record (an append-only
    JSONL writer never splits a record across a `\\n`); otherwise the offset is
    left where it is so the next pass re-reads the whole record. Advancing past a
    partial line would both drop the event and corrupt the following parse.
    """
    if raw.endswith(b"\n") or not line:
        return True
    try:
        json.loads(line)
        return True
    except Exception:
        return False


async def _load_locked_checkpoint(db: AsyncSession, filename: str) -> tuple[TelemetryIngestCheckpoint, bool]:
    """Fetch (creating if needed) the ingest checkpoint with a row lock on PG.

    Returns `(checkpoint, existed)`. Locking the checkpoint prevents two
    concurrent ingest passes from reading the same byte range and racing to
    insert identical events.
    """
    stmt = select(TelemetryIngestCheckpoint).where(TelemetryIngestCheckpoint.filename == filename)
    if _is_pg(db):
        stmt = stmt.with_for_update()
    cp = (await db.execute(stmt)).scalar_one_or_none()
    if cp is not None:
        return cp, True

    # No row yet: create the placeholder first so the lock can be taken on it.
    # Use a savepoint so a concurrent-create IntegrityError does not roll back
    # the caller's transaction (e.g. a BackgroundJob flushed by admin sync),
    # and never commit/rollback the caller's outer transaction here. The caller
    # commits the checkpoint together with the events it guards.
    try:
        async with db.begin_nested():
            db.add(
                TelemetryIngestCheckpoint(
                    filename=filename, byte_offset=0, line_count=0, updated_at=utcnow()
                )
            )
            await db.flush()
    except IntegrityError:
        # Another ingester created it concurrently — its row wins. The savepoint
        # rollback leaves the surrounding transaction intact.
        pass
    stmt = select(TelemetryIngestCheckpoint).where(TelemetryIngestCheckpoint.filename == filename)
    if _is_pg(db):
        stmt = stmt.with_for_update()
    cp = (await db.execute(stmt)).scalar_one_or_none()
    return cp, False  # type: ignore[return-value]


async def _existing_event_hashes(db: AsyncSession, hashes: list[str]) -> set[str]:
    """Resolve which event hashes are already stored, in batched IN(...) queries."""
    found: set[str] = set()
    for i in range(0, len(hashes), _INGEST_CHUNK):
        chunk = hashes[i : i + _INGEST_CHUNK]
        rows = (
            await db.execute(select(TelemetryEvent.event_hash).where(TelemetryEvent.event_hash.in_(chunk)))
        ).scalars().all()
        found.update(rows)
    return found


async def _bulk_insert_events(db: AsyncSession, rows: list[dict[str, Any]]) -> None:
    """Insert events in chunks, ignoring conflicts so concurrent ingesters cannot clash."""
    if not rows:
        return
    bind = db.get_bind()
    dialect = bind.dialect.name if bind is not None else ""
    for i in range(0, len(rows), _INGEST_CHUNK):
        chunk = rows[i : i + _INGEST_CHUNK]
        if dialect == "postgresql":
            from sqlalchemy.dialects.postgresql import insert as dialect_insert
        elif dialect == "sqlite":
            from sqlalchemy.dialects.sqlite import insert as dialect_insert
        else:
            db.add_all([TelemetryEvent(**r) for r in chunk])
            continue
        await db.execute(
            dialect_insert(TelemetryEvent).values(chunk).on_conflict_do_nothing(index_elements=["event_hash"])
        )


def _read_telemetry_file_batch(
    p: Path, offset: int, limit: int = _INGEST_CHUNK
) -> tuple[int, int, int, list[tuple[str, dict[str, Any]]], bool]:
    """Read a bounded batch of complete JSONL records from `offset` (blocking; run in a thread).

    Returns `(new_offset, new_lines, skipped_lines, [(event_hash, record), ...], done)`.
    Keeping each batch bounded avoids materializing an entire large file in memory.
    """
    new_offset = offset
    new_lines = 0
    skipped = 0
    entries: list[tuple[str, dict[str, Any]]] = []
    done = True
    with p.open("rb") as fh:
        fh.seek(offset)
        while len(entries) < limit:
            raw_bytes = fh.readline()
            if not raw_bytes:
                break
            line = raw_bytes.decode("utf-8", errors="replace").strip()
            if not line:
                # Blank line: safe to consume, nothing to parse.
                new_offset = fh.tell()
                continue
            if not _line_is_complete(raw_bytes, line):
                # Partial trailing line — stop here and keep the offset so the
                # next pass re-reads the whole record.
                break
            new_offset = fh.tell()
            new_lines += 1
            try:
                rec = json.loads(line)
            except Exception:
                skipped += 1
                continue
            if not isinstance(rec, dict):
                skipped += 1
                continue
            ehash = sha256_hex(f"{p.name}:{line}")
            entries.append((ehash, rec))
        else:
            # Hit the batch limit before EOF; caller keeps reading from new_offset.
            done = False
    return new_offset, new_lines, skipped, entries, done


async def ingest_telemetry_dir(
    db: AsyncSession,
    settings: Settings,
    *,
    salt_fn: Callable[[Settings], str] | None = None,
) -> dict[str, Any]:
    """Incrementally ingest `telemetry_dir/*.jsonl` into `telemetry_events` using byte checkpoints."""
    tdir = Path(settings.telemetry_dir)
    if not tdir.is_dir():
        return {"ok": True, "available": False, "files_scanned": 0, "inserted": 0, "skipped": 0}

    try:
        files = await asyncio.to_thread(lambda: sorted(tdir.glob("*.jsonl")))
    except OSError:
        files = []
    inserted = 0
    skipped = 0
    files_scanned = 0
    resolve_salt = salt_fn or _persist_anon_client_salt

    existing_hashes_cache: set[str] = set()
    for p in files:
        files_scanned += 1
        try:
            file_size = (await asyncio.to_thread(p.stat)).st_size
        except OSError:
            continue
        cp, _existed = await _load_locked_checkpoint(db, p.name)
        if cp is None:
            continue
        offset = int(cp.byte_offset or 0)
        if file_size < offset:
            # File truncated/rotated
            offset = 0
        if file_size == offset:
            await db.commit()
            continue

        fallback_day = _fmt_day_from_stem(p.stem)
        server_day = _server_day_for_file(p, fallback_day)
        anon_salt = await asyncio.to_thread(resolve_salt, settings)
        total_new_lines = 0
        cur_offset = offset
        try:
            while True:
                prev_offset = cur_offset
                new_offset, batch_lines, file_skipped, entries, done = await asyncio.to_thread(
                    _read_telemetry_file_batch, p, cur_offset, _INGEST_CHUNK
                )
                skipped += file_skipped
                total_new_lines += batch_lines
                cur_offset = new_offset
                # (event_hash, event row kwargs) for this bounded batch.
                pending: list[tuple[str, dict[str, Any]]] = []

                for ehash, rec in entries:
                    kind = str(rec.get("kind") or "unknown")
                    data = rec.get("data") if isinstance(rec.get("data"), dict) else {}
                    aname = str(data.get("action") or data.get("node") or "")
                    if kind == "task_summary" and aname in NOISE_ACTIONS:
                        skipped += 1
                        continue

                    if ehash in existing_hashes_cache:
                        skipped += 1
                        continue

                    dt, _client_day = _parse_ts(str(rec.get("ts") or ""), server_day)
                    # Window bucketing is server-authoritative: a client clock set to a
                    # future date must not evict real days from the dashboard window.
                    day_bucket = server_day
                    raw_client = str(rec.get("client") or "").strip()
                    client_anon = hmac_anon_client(anon_salt, raw_client, "client") if raw_client else ""
                    version = normalize_version(str(rec.get("version") or "0.0.0")) or "0.0.0"
                    outcome = str(data.get("outcome") or "") if kind == "task_summary" else ""
                    dur_val = data.get("duration_s")
                    dur_s = _safe_float(dur_val)
                    data = _sanitize_json_value(data)
                    metrics = data.get("metrics") if isinstance(data.get("metrics"), dict) else {}
                    stop_reason = str(metrics.get("stop_reason") or data.get("stop_reason") or "")[:80]

                    existing_hashes_cache.add(ehash)
                    pending.append((
                        ehash,
                        {
                            "event_hash": ehash,
                            "ts": dt,
                            "day_bucket": day_bucket,
                            "kind": kind[:40],
                            "version": version[:80],
                            "client_anon_hash": client_anon,
                            "action": aname[:120],
                            "outcome": outcome[:32],
                            "duration_s": dur_s,
                            "stop_reason": stop_reason,
                            "data": data,
                        },
                    ))

                # Deduplicate against the DB in batches instead of one SELECT per line.
                if pending:
                    known = await _existing_event_hashes(db, [eh for eh, _ in pending])
                    rows = [row for eh, row in pending if eh not in known]
                    skipped += len(pending) - len(rows)
                    await _bulk_insert_events(db, rows)
                    inserted += len(rows)

                if done or new_offset == prev_offset:
                    break
        except OSError:
            continue

        cp.byte_offset = cur_offset
        cp.line_count = int(cp.line_count or 0) + total_new_lines
        cp.updated_at = utcnow()
        await db.commit()

    return {
        "ok": True,
        "available": True,
        "files_scanned": files_scanned,
        "inserted": inserted,
        "skipped": skipped,
    }
