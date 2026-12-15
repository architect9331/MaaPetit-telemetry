"""PostgreSQL-backed Telemetry ingestion and aggregation service."""

from __future__ import annotations

import asyncio
from collections import defaultdict
from datetime import datetime, timezone
import json
import logging
import math
import os
from pathlib import Path
import re
import secrets
import time
from typing import Any

from sqlalchemy import desc, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.security import hmac_anon_client, sanitize_error_text, sha256_hex
from app.db.base import utcnow
from app.db.models import OfficialRelease, TelemetryEvent, TelemetryIngestCheckpoint
from app.services.github_service import normalize_version
from app.services.panel_service import build_dynamic_panels, load_effective_catalog

logger = logging.getLogger(__name__)

NOISE_ACTIONS = frozenset({
    "LogMessageAction",
    "PressConfiguredKeyAction",
    "InspectUIAction",
})

ACTION_META: dict[str, tuple[str, str]] = {
    "maapetit.coastal_fishing": ("海岸巡逻自动钓鱼", "钓鱼"),
    "maapetit.inland_lake_fishing": ("鱼塘自动钓鱼", "钓鱼"),
    "maapetit.bazaar_bridge_fishing": ("星空街市绕桥钓鱼", "钓鱼"),
    "maapetit.fishing": ("定点自动钓鱼", "钓鱼"),
    "maapetit.tree_chopping": ("自动砍树", "做菜与生产"),
    "maapetit.recipe_explore": ("菜谱探索与配方提示", "做菜与生产"),
    "maapetit.auto_recovery": ("拜访回家自动复位", "探索与寻路"),
    "maapetit.npc_chat": ("自动找友邻聊天", "日常领奖"),
    "maapetit.star_visit": ("星空码自动拜访", "探索与寻路"),
    "maapetit.map_scan": ("岛屿地图扫描", "探索与寻路"),
    "maapetit.planet_pond_fishing": ("本星河塘钓鱼", "钓鱼"),
    "maapetit.freshwater_loop_local": ("淡水循环钓鱼", "钓鱼"),
    "maapetit.claim_mail": ("领取飞件箱", "日常领奖"),
    "maapetit.claim_events": ("活动中心签到与领奖", "日常领奖"),
    "maapetit.claim_footprints": ("领取足迹手册", "日常领奖"),
    "maapetit.claim_encyclopedia": ("领取万象收藏", "日常领奖"),
    "maapetit.claim_bazaar_daily": ("星空街市·每日交游", "日常领奖"),
    "maapetit.redeem_codes": ("兑换码兑换", "日常领奖"),
    "maapetit.auto_cook": ("自动做菜", "做菜与生产"),
    "maapetit.shop_bulk_buy": ("商店批量购买", "做菜与生产"),
    "maapetit.orchard": ("果园管理", "做菜与生产"),
    "maapetit.clear_linked_backpack": ("清理关联背包", "做菜与生产"),
    "maapetit.exploration": ("探索/巡逻", "探索与寻路"),
    "maapetit.auto_navigate": ("自动寻路", "探索与寻路"),
    "maapetit.nav_three_trees": ("三棵树寻路", "探索与寻路"),
    "maapetit.follow_quest_marker": ("追踪任务标点", "探索与寻路"),
    "maapetit.start_game": ("启动游戏", "游戏启停"),
    "maapetit.close_game": ("关闭游戏", "游戏启停"),
    "maapetit.vitality_monitor": ("活力值监控", "其他"),
}

FISHING_ACTION_TO_MODE = {
    "maapetit.fishing": "spot",
    "maapetit.coastal_fishing": "coastal",
    "maapetit.inland_lake_fishing": "inland_lake",
    "maapetit.bazaar_bridge_fishing": "bazaar_bridge",
}

FISHING_MODE_LABELS = {
    "coastal": "海岸巡逻钓鱼",
    "inland_lake": "鱼塘自动钓鱼",
    "bazaar_bridge": "星空街市绕桥钓鱼",
    "spot": "定点自动钓鱼",
}

NAV_MODE_LABELS = {
    "bazaar": "前往星空街市（艾莎莎尼传送）",
    "isashani_only": "仅寻路找艾莎莎尼",
    "npc": "寻路找指定友邻",
    "home": "回到家园",
    "unknown": "其他寻路",
}

# Legacy/alternate nav mode ids map onto the canonical catalog keys so admin
# overrides for either name apply to incoming events.
NAV_MODE_ALIASES = {
    "aisashani": "isashani_only",
    "custom": "npc",
}

TREE_ROUTE_STYLE_ALIASES = {
    "line": "white_line",
}

ASSIST_MODULE_LABELS = {
    "auto_eat": "自动吃食物",
    "auto_jump": "自动跳跃",
    "auto_sprint": "自动冲刺",
    "cooking": "做菜辅助",
    "encyclopedia": "万象收藏领奖",
    "footprints": "足迹手册领奖",
    "auto_dialogue": "自动推对话",
    "dialogue": "自动推对话",
    "auto_pickup": "自动拾取",
    "pickup": "自动拾取",
    "auto_fish": "手动钓鱼收线辅助",
    "auto_catch": "钓鱼自动提钩",
    "fishing": "手动钓鱼收线辅助",
    "auto_bug": "捕虫辅助",
    "bug": "捕虫辅助",
    "rhythm": "音游辅助",
}

ASSIST_TRIGGER_LABELS = {
    "advances": "对话推进",
    "choice_blocks": "黑名单拦截选项",
    "pickups": "自动拾取",
    "reels": "收线辅助",
    "eats": "自动进食",
    "jumps": "自动跳跃",
    "catches": "钓鱼完成",
    "bugs": "捕虫触发",
    "cooking_clicks": "烹饪点击",
    "rhythm_runs": "音游场次",
    "footprints_claims": "足迹领奖",
    "encyclopedia_claims": "万象收藏领奖",
}

GFX_PRESET_LABELS = {
    "0": "极低 (0)",
    "1": "低 (1)",
    "2": "中 (2)",
    "3": "高 (3)",
    "4": "极高 (4)",
    "unknown": "未知",
}

_SEMVER_RE = re.compile(
    r"^v?(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.?(\d+))?",
    re.IGNORECASE,
)


def parse_semver_key(version: str) -> tuple[int, int, int, int, int, str]:
    raw = str(version or "").strip()
    m = _SEMVER_RE.match(raw)
    if not m:
        return (0, 0, 0, 0, 0, raw)
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
    pre_tag = (m.group(4) or "").lower()
    pre_num = int(m.group(5) or 0)
    if not pre_tag:
        stage_rank = 4
    else:
        stage_rank = {"alpha": 1, "beta": 2, "rc": 3}.get(pre_tag, 0)
    return (major, minor, patch, stage_rank, pre_num, raw)


def action_meta(action: str, catalog: dict[str, Any] | None = None) -> tuple[str, str]:
    if catalog and isinstance(catalog.get("actions"), dict):
        short = action.removeprefix("maapetit.")
        entry = catalog["actions"].get(action) or catalog["actions"].get(short)
        if isinstance(entry, dict) and entry.get("label"):
            return str(entry["label"]), str(entry.get("category") or "其他")
    if action in ACTION_META:
        return ACTION_META[action]
    clean = action.removeprefix("maapetit.")
    return (clean, "其他")


def _median(values: list[float]) -> float | None:
    clean = [v for v in values if math.isfinite(v)]
    if not clean:
        return None
    s = sorted(clean)
    n = len(s)
    mid = n // 2
    if n % 2 == 1:
        return round(s[mid], 2)
    return round((s[mid - 1] + s[mid]) / 2.0, 2)


def _safe_float(value: Any, default: float | None = None) -> float | None:
    """Coerce a finite float, rejecting bool/NaN/Inf and unparseable strings."""
    if isinstance(value, bool) or value is None:
        return default
    try:
        f = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(f):
        return default
    return f


def _safe_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, int):
        return value
    try:
        f = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(f):
        return default
    return int(f)


def _sanitize_json_value(value: Any) -> Any:
    """Recursively replace non-finite floats so JSON/JSONB serialization never fails."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {str(k): _sanitize_json_value(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_sanitize_json_value(v) for v in value]
    return value


def _catalog_labels(catalog: dict[str, Any], section: str, defaults: dict[str, str]) -> dict[str, str]:
    """Merge catalog overrides over built-in labels so admin overrides take effect."""
    out = dict(defaults)
    sect = catalog.get(section) if isinstance(catalog, dict) else None
    if isinstance(sect, dict):
        for k, v in sect.items():
            if isinstance(v, dict):
                label = v.get("label") or v.get("name")
                if label:
                    out[str(k)] = str(label)
            elif v is not None:
                out[str(k)] = str(v)
    return out


def _resolve_catalog_label(
    labels: dict[str, str], key: str, aliases: dict[str, str] | None = None
) -> str:
    canon = (aliases or {}).get(key, key)
    if canon in labels:
        return labels[canon]
    return labels.get(key, key)


def _is_valid_day(day: str) -> bool:
    if not day or len(day) != 10:
        return False
    try:
        datetime.strptime(day, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _server_day_for_file(p: Path, fallback_day: str) -> str:
    """Authoritative day bucket: server-side JSONL filename date, then file mtime."""
    if _is_valid_day(fallback_day):
        return fallback_day
    try:
        return datetime.fromtimestamp(p.stat().st_mtime, tz=timezone.utc).strftime("%Y-%m-%d")
    except OSError:
        return utcnow().strftime("%Y-%m-%d")


# Fallback domain salt when no writable persistent salt store is available.
# The persistent per-install salt lives in <data_dir>/anon_client_salt and is
# independent of session_secret: rotating the session secret must not rehash
# every client and break cross-batch unique-client dedup.
_ANON_CLIENT_SALT = "maapetit-telemetry-anon-client-v3"
_ANON_SALT_CACHE: dict[str, str] = {}


def _read_salt_file(path: Path) -> str:
    try:
        raw = path.read_text(encoding="utf-8").strip()
        return raw if len(raw) >= 16 and len(raw) <= 256 else ""
    except OSError:
        return ""


def _persist_anon_client_salt(settings: Settings) -> str:
    """Return the per-install anonymous-client HMAC salt, persisting it on first use."""
    try:
        path = Path(settings.data_dir) / "anon_client_salt"
    except Exception:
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
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            # Another worker created it concurrently; wait briefly for its write.
            for _ in range(10):
                salt = _read_salt_file(path)
                if salt:
                    _ANON_SALT_CACHE[key] = salt
                    return salt
                time.sleep(0.01)
            logger.warning("anon_client_salt_unreadable path=%s; using fallback salt", path)
            return _ANON_CLIENT_SALT
        try:
            os.write(fd, candidate.encode("ascii"))
        finally:
            os.close(fd)
        _ANON_SALT_CACHE[key] = candidate
        return candidate
    except OSError as exc:
        logger.warning("anon_client_salt_unavailable path=%s err=%s; using fallback salt", path, exc)
        _ANON_SALT_CACHE[key] = _ANON_CLIENT_SALT
        return _ANON_CLIENT_SALT


def _fmt_day_from_stem(stem: str) -> str:
    if len(stem) == 8 and stem.isdigit():
        day = f"{stem[0:4]}-{stem[4:6]}-{stem[6:8]}"
        if _is_valid_day(day):
            return day
    return ""


def _parse_ts(raw_ts: str, fallback_day: str) -> tuple[datetime, str]:
    """Parse the client timestamp but pin it to the server-authoritative file day.

    A client clock set to a future date must not sort to the top of failure
    feeds or affect day ordering: only time-of-day is taken from the client, and
    the calendar date comes from the server-side JSONL filename/mtime.
    """
    server_day = fallback_day if _is_valid_day(fallback_day) else ""
    server_midnight: datetime | None = None
    if server_day:
        server_midnight = datetime.fromisoformat(f"{server_day}T00:00:00+00:00")

    s = str(raw_ts or "").strip()
    if s:
        try:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            dt = dt.astimezone(timezone.utc)
            if server_midnight is not None:
                dt = server_midnight.replace(
                    hour=dt.hour, minute=dt.minute, second=dt.second, microsecond=dt.microsecond
                )
                return dt, server_day
            return dt, dt.strftime("%Y-%m-%d")
        except ValueError:
            pass
    if server_midnight is not None:
        return server_midnight, server_day
    now = utcnow()
    return now, now.strftime("%Y-%m-%d")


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


async def ingest_telemetry_dir(db: AsyncSession, settings: Settings) -> dict[str, Any]:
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
        anon_salt = _persist_anon_client_salt(settings)
        total_new_lines = 0
        cur_offset = offset
        try:
            while True:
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

                if done or new_offset == cur_offset:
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


def _new_fishing_bucket() -> dict[str, Any]:
    return {
        "sessions": 0,
        "active_sessions": 0,
        "total_duration_s": 0.0,
        "total_casts": 0,
        "total_catches": 0,
        "total_gold_catches": 0,
        "total_eats": 0,
        "total_walk_s": 0.0,
        "rates_cph": [],
        "losses": defaultdict(int),
        "cancel_reasons": defaultdict(int),
        "stop_reasons": defaultdict(int),
    }


def _accumulate_fishing_bucket(bucket: dict[str, Any], duration_s: float, m: dict[str, Any]) -> None:
    duration_s = _safe_float(duration_s, 0.0) or 0.0
    casts = _safe_int(m.get("casts"), 0)
    catches = _safe_int(m.get("catches"), 0)
    gold_catches = _safe_int(m.get("gold_catches"), 0)
    eats = _safe_int(m.get("eats"), 0)
    walk_s = _safe_float(m.get("walk_s"), 0.0) or 0.0
    bucket["sessions"] += 1
    if duration_s >= 15.0 or casts > 0:
        bucket["active_sessions"] += 1
        bucket["total_duration_s"] += max(0.0, duration_s)
        bucket["total_casts"] += max(0, casts)
        bucket["total_catches"] += max(0, catches)
        bucket["total_gold_catches"] += max(0, gold_catches)
        bucket["total_eats"] += max(0, eats)
        bucket["total_walk_s"] += max(0.0, walk_s)
        if duration_s >= 60.0 and catches > 0:
            bucket["rates_cph"].append(catches * 3600.0 / duration_s)
    for key in (
        "aim_cancels",
        "escaped",
        "misses",
        "bite_timeouts",
        "cast_cancels",
        "reel_failures",
        "turnarounds",
        "pier_bypasses",
        "crossings",
        "avoided_spots",
        "hit_casts",
        "fallback_casts",
    ):
        val = _safe_int(m.get(key), 0)
        if val > 0:
            bucket["losses"][key] += val
    if m.get("pose_lost"):
        bucket["losses"]["pose_lost"] += 1
    sr = str(m.get("stop_reason") or "").strip()
    if sr:
        bucket["stop_reasons"][sr] += 1
    cr = m.get("cancel_reasons")
    if isinstance(cr, dict):
        for rk, rv in cr.items():
            iv = _safe_int(rv, 0)
            if iv > 0:
                bucket["cancel_reasons"][str(rk)] += iv


def _finalize_fishing_bucket(bucket: dict[str, Any]) -> dict[str, Any]:
    dur = _safe_float(bucket["total_duration_s"], 0.0) or 0.0
    casts = int(bucket["total_casts"])
    catches = int(bucket["total_catches"])
    gold = int(bucket["total_gold_catches"])
    walk_s = float(bucket["total_walk_s"])
    rates = sorted(bucket["rates_cph"])
    med_cph = round(rates[len(rates) // 2], 1) if rates else None
    return {
        "sessions": bucket["sessions"],
        "active_sessions": bucket["active_sessions"],
        "total_duration_s": round(dur, 1),
        "total_casts": casts,
        "total_catches": catches,
        "total_gold_catches": gold,
        "total_eats": int(bucket["total_eats"]),
        "catches_per_hour": round(catches * 3600.0 / dur, 1) if dur > 0 else None,
        "median_catches_per_hour": med_cph,
        "sec_per_catch": round(dur / catches, 1) if catches > 0 else None,
        "cast_success_rate": round(catches / casts, 4) if casts > 0 else None,
        "gold_ratio": round(gold / catches, 4) if catches > 0 else None,
        "walk_ratio": round(walk_s / dur, 4) if dur > 0 and walk_s > 0 else None,
        "losses": dict(sorted(bucket["losses"].items(), key=lambda kv: -kv[1])),
        "cancel_reasons": dict(sorted(bucket["cancel_reasons"].items(), key=lambda kv: -kv[1])),
        "stop_reasons": dict(sorted(bucket["stop_reasons"].items(), key=lambda kv: -kv[1])),
    }


def _fishing_variant_key(mode: str, m: dict[str, Any]) -> str:
    if mode == "spot":
        aim_tag = "自动瞄准" if m.get("auto_aim") else "固定抛竿"
        qual = str(m.get("target_quality") or "all")
        return f"定点 · {aim_tag} · {qual}"
    if mode == "coastal":
        qual = str(m.get("target_quality") or "all")
        strat = str(m.get("cast_strategy") or "").strip()
        return f"海岸 · {qual}" + (f" · {strat}" if strat else "")
    if mode == "inland_lake":
        qual = str(m.get("target_quality") or "all")
        strat = str(m.get("cast_strategy") or "").strip()
        return f"鱼塘 · {qual}" + (f" · {strat}" if strat else "")
    if mode == "bazaar_bridge":
        avoid_tag = "抢鱼回避开" if m.get("avoid_competition", True) else "抢鱼回避关"
        return f"街市绕桥 · {avoid_tag}"
    return mode


def _new_tree_bucket() -> dict[str, Any]:
    return {
        "sessions": 0,
        "completed": 0,
        "failed": 0,
        "exception": 0,
        "stopped": 0,
        "total_duration_s": 0.0,
        "total_trees": 0,
        "total_steps": 0,
        "total_eats": 0,
        "trees_list": [],
        "observe_ms_p50_list": [],
        "stop_reasons": defaultdict(int),
    }


def _accumulate_tree_bucket(bucket: dict[str, Any], outcome: str, duration_s: float, m: dict[str, Any]) -> None:
    bucket["sessions"] += 1
    if outcome in ("completed", "failed", "exception", "stopped"):
        bucket[outcome] += 1
    duration_s = _safe_float(duration_s, 0.0) or 0.0
    if 0 <= duration_s < 86400 * 3:
        bucket["total_duration_s"] += float(duration_s)
    trees = max(0, _safe_int(m.get("trees_chopped"), 0))
    steps = max(0, _safe_int(m.get("grid_steps"), 0))
    eats = max(0, _safe_int(m.get("eats"), 0))
    bucket["total_trees"] += trees
    bucket["total_steps"] += steps
    bucket["total_eats"] += eats
    bucket["trees_list"].append(float(trees))
    obs = _safe_float(m.get("observe_ms_p50"))
    if obs is not None and 0.0 <= obs <= 5000.0:
        bucket["observe_ms_p50_list"].append(obs)
    sr = str(m.get("stop_reason") or "").strip()
    if sr:
        bucket["stop_reasons"][sr] += 1


def _finalize_tree_bucket(bucket: dict[str, Any]) -> dict[str, Any]:
    sess = int(bucket["sessions"])
    eff = int(bucket["completed"]) + int(bucket["failed"]) + int(bucket["exception"])
    dur = _safe_float(bucket["total_duration_s"], 0.0) or 0.0
    trees = int(bucket["total_trees"])
    return {
        "sessions": sess,
        "effective_runs": eff,
        "completed": int(bucket["completed"]),
        "failed": int(bucket["failed"]),
        "exception": int(bucket["exception"]),
        "stopped": int(bucket["stopped"]),
        "effective_success_rate": round(bucket["completed"] / eff, 4) if eff > 0 else None,
        "total_trees": trees,
        "avg_trees": round(trees / sess, 1) if sess > 0 else None,
        "median_trees": _median(bucket["trees_list"]),
        "avg_steps": round(bucket["total_steps"] / sess, 1) if sess > 0 else None,
        "trees_per_hour": round(trees * 3600.0 / dur, 1) if dur > 30.0 else None,
        "total_eats": int(bucket["total_eats"]),
        "observe_ms_p50_median": _median(bucket["observe_ms_p50_list"]),
        "stop_reasons": dict(sorted(bucket["stop_reasons"].items(), key=lambda kv: -kv[1])),
    }


def filter_dashboard_for_tier(payload: dict[str, Any], tier_rank: int) -> dict[str, Any]:
    out = dict(payload)
    if isinstance(payload.get("panels"), list):
        out["panels"] = [
            p for p in payload["panels"] if int((p or {}).get("min_rank", 1)) <= tier_rank
        ]
    if tier_rank >= 2:
        return out
    out.pop("fishing", None)
    out.pop("tree_chopping", None)
    out.pop("recipe_explore", None)
    out.pop("auto_recovery", None)
    out.pop("action_details", None)
    return out


async def _load_official_versions(db: AsyncSession) -> set[str]:
    """Lower-cased set of officially released version strings."""
    return {
        normalize_version(r).lower()
        for r in (await db.execute(select(OfficialRelease.version))).scalars().all()
        if r
    }


async def _load_window_events(
    db: AsyncSession,
    days: int,
) -> tuple[list[str], list[TelemetryEvent], set[str]]:
    days = max(1, min(30, int(days)))
    today = utcnow().strftime("%Y-%m-%d")
    day_rows = (
        await db.execute(
            select(TelemetryEvent.day_bucket)
            .where(TelemetryEvent.day_bucket <= today)
            .distinct()
            .order_by(desc(TelemetryEvent.day_bucket))
            .limit(days)
        )
    ).scalars().all()
    all_days = sorted(day_rows)
    if not all_days:
        return [], [], set()

    events = (
        await db.execute(
            select(TelemetryEvent)
            .where(TelemetryEvent.day_bucket.in_(all_days))
            .order_by(TelemetryEvent.ts.asc())
        )
    ).scalars().all()

    return all_days, list(events), await _load_official_versions(db)


async def get_dashboard(
    db: AsyncSession,
    *,
    days: int = 7,
    version: str = "",
    include_unreleased: bool = False,
    _preloaded: tuple[list[str], list[TelemetryEvent], set[str], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    days = max(1, min(30, int(days)))
    ver_filter = str(version or "").strip()
    if _preloaded is not None:
        # Reuse an already-loaded window (see get_release_diff) instead of hitting
        # the database and re-deserializing every event a second/third time.
        all_days, raw_events, official_versions, catalog = _preloaded
    else:
        catalog = await load_effective_catalog(db)
        all_days, raw_events, official_versions = await _load_window_events(db, days)

    filtered_unreleased_events = 0
    if not include_unreleased and official_versions:
        kept: list[TelemetryEvent] = []
        for ev in raw_events:
            if normalize_version(ev.version).lower() in official_versions:
                kept.append(ev)
            else:
                filtered_unreleased_events += 1
        events = kept
    else:
        events = raw_events

    ver_events: dict[str, int] = defaultdict(int)
    ver_clients: dict[str, set[str]] = defaultdict(set)
    ver_eff_ok: dict[str, int] = defaultdict(int)
    ver_eff_total: dict[str, int] = defaultdict(int)
    matrix_counts: dict[str, dict[str, dict[str, int]]] = defaultdict(
        lambda: defaultdict(lambda: {"completed": 0, "failed": 0, "exception": 0, "stopped": 0})
    )
    fish_mode_ver: dict[str, dict[str, dict[str, Any]]] = defaultdict(
        lambda: defaultdict(_new_fishing_bucket)
    )

    fishing_mode_labels = _catalog_labels(catalog, "fishing_modes", FISHING_MODE_LABELS)
    nav_mode_labels = _catalog_labels(catalog, "nav_modes", NAV_MODE_LABELS)
    assist_module_labels = _catalog_labels(catalog, "assist_modules", ASSIST_MODULE_LABELS)
    assist_trigger_labels = _catalog_labels(catalog, "assist_triggers", ASSIST_TRIGGER_LABELS)
    gfx_preset_labels = _catalog_labels(catalog, "gfx_presets", GFX_PRESET_LABELS)

    for ev in events:
        v = ev.version or "0.0.0"
        c = ev.client_anon_hash
        k = ev.kind
        d = ev.data if isinstance(ev.data, dict) else {}
        ver_events[v] += 1
        if c:
            ver_clients[v].add(c)
        if k == "task_summary":
            aname = ev.action or str(d.get("action") or d.get("node") or "unknown")
            outcome = ev.outcome or str(d.get("outcome") or "unknown")
            if outcome in ("completed", "failed", "exception", "stopped"):
                matrix_counts[aname][v][outcome] += 1
            if outcome in ("completed", "failed", "exception"):
                ver_eff_total[v] += 1
                if outcome == "completed":
                    ver_eff_ok[v] += 1
            m = d.get("metrics") if isinstance(d.get("metrics"), dict) else {}
            fmode = str(m.get("mode") or FISHING_ACTION_TO_MODE.get(aname) or "")
            if fmode and fmode in fishing_mode_labels:
                _accumulate_fishing_bucket(fish_mode_ver[fmode][v], _safe_float(ev.duration_s, 0.0) or 0.0, m)

    total_unfiltered = len(events)
    versions_list = []
    for v in sorted(ver_events.keys(), key=parse_semver_key, reverse=True):
        eff_n = ver_eff_total[v]
        versions_list.append({
            "version": v,
            "events": ver_events[v],
            "unique_clients": len(ver_clients[v]),
            "share": round(ver_events[v] / total_unfiltered, 4) if total_unfiltered else 0.0,
            "effective_runs": eff_n,
            "effective_success_rate": round(ver_eff_ok[v] / eff_n, 4) if eff_n else None,
        })

    recs = [ev for ev in events if (ev.version or "0.0.0") == ver_filter] if ver_filter else events

    by_kind: dict[str, int] = defaultdict(int)
    unique_clients: set[str] = set()
    day_stats: dict[str, dict[str, Any]] = {
        day: {
            "date": day,
            "events": 0,
            "clients": set(),
            "completed": 0,
            "failed": 0,
            "exception": 0,
            "stopped": 0,
        }
        for day in all_days
    }
    feat_counts: dict[str, dict[str, int]] = defaultdict(
        lambda: {"completed": 0, "failed": 0, "exception": 0, "stopped": 0, "early_stop": 0, "other": 0}
    )
    feat_durations: dict[str, list[float]] = defaultdict(list)
    feat_daily: dict[str, dict[str, dict[str, int]]] = defaultdict(
        lambda: defaultdict(lambda: {"completed": 0, "failed": 0, "exception": 0, "stopped": 0})
    )
    action_num_metrics: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    action_cat_metrics: dict[str, dict[str, dict[str, dict[str, int]]]] = defaultdict(
        lambda: defaultdict(lambda: defaultdict(lambda: {"total": 0, "completed": 0, "effective": 0}))
    )

    fish_by_mode: dict[str, dict[str, Any]] = defaultdict(_new_fishing_bucket)
    fish_by_variant: dict[str, dict[str, Any]] = defaultdict(_new_fishing_bucket)
    inland_by_backend: dict[str, dict[str, Any]] = defaultdict(_new_fishing_bucket)
    inland_by_sprint: dict[str, dict[str, Any]] = defaultdict(_new_fishing_bucket)

    tree_by_style: dict[str, dict[str, Any]] = defaultdict(_new_tree_bucket)
    tree_line_by_detector: dict[str, dict[str, Any]] = defaultdict(_new_tree_bucket)
    tree_line_by_backend: dict[str, dict[str, Any]] = defaultdict(_new_tree_bucket)

    recipe_runs = 0
    recipe_completed = 0
    recipe_new_unlocked = 0
    recipe_reused = 0
    recipe_missed = 0
    recipe_modes: dict[str, int] = defaultdict(int)
    recipe_stops: dict[str, int] = defaultdict(int)

    recovery_runs = 0
    recovery_ok = 0
    recovery_stages: dict[str, int] = defaultdict(int)

    nav_modes: dict[str, dict[str, Any]] = defaultdict(
        lambda: {"reached": 0, "failed": 0, "timeout": 0, "map_track_failed": 0, "other": 0, "durations": []}
    )
    rhythm_outcomes: dict[str, int] = defaultdict(int)
    rhythm_rounds: list[float] = []
    rhythm_notes: list[float] = []
    rhythm_bars: list[float] = []
    rhythm_durs: list[float] = []

    assist_sessions = 0
    assist_duration_s = 0.0
    assist_enabled: dict[str, int] = defaultdict(int)
    assist_triggers: dict[str, int] = defaultdict(int)

    env_samples = 0
    env_aspect: dict[str, int] = defaultdict(int)
    env_res: dict[str, int] = defaultdict(int)
    env_preset: dict[str, int] = defaultdict(int)
    env_hdr: dict[str, int] = defaultdict(int)
    env_dpi: dict[str, int] = defaultdict(int)
    env_monitors: dict[str, int] = defaultdict(int)
    env_os: dict[str, int] = defaultdict(int)
    env_os_major: dict[str, int] = defaultdict(int)
    env_cpu_cores: dict[str, int] = defaultdict(int)
    env_ort: dict[str, int] = defaultdict(int)
    env_cap_p50: list[float] = []
    env_cap_p95: list[float] = []
    env_ocr_p50: list[float] = []

    total_completed = 0
    total_failed = 0
    total_exception = 0
    total_stopped = 0

    for ev in recs:
        k = ev.kind
        c = ev.client_anon_hash
        day = ev.day_bucket
        d = ev.data if isinstance(ev.data, dict) else {}
        by_kind[k] += 1
        if c:
            unique_clients.add(c)
        ds = day_stats.get(day)
        if ds is not None:
            ds["events"] += 1
            if c:
                ds["clients"].add(c)

        if k == "task_summary":
            aname = ev.action or str(d.get("action") or d.get("node") or "unknown")
            outcome = ev.outcome or str(d.get("outcome") or "unknown")
            fc = feat_counts[aname]
            if outcome in ("completed", "failed", "exception", "stopped"):
                fc[outcome] += 1
                if ds is not None:
                    ds[outcome] += 1
                feat_daily[aname][day][outcome] += 1
                if outcome == "completed":
                    total_completed += 1
                elif outcome == "failed":
                    total_failed += 1
                elif outcome == "exception":
                    total_exception += 1
                elif outcome == "stopped":
                    total_stopped += 1
            else:
                fc["other"] += 1
            if d.get("early_stop"):
                fc["early_stop"] += 1
            dur_s = _safe_float(ev.duration_s)
            if dur_s is not None and 0 <= dur_s < 86400 * 3:
                feat_durations[aname].append(dur_s)

            m = d.get("metrics") if isinstance(d.get("metrics"), dict) else {}
            is_eff = outcome in ("completed", "failed", "exception")
            is_ok = outcome == "completed"
            for mk, mv in m.items():
                if mv is None or str(mk).startswith("_"):
                    continue
                if isinstance(mv, bool):
                    sv = "是" if mv else "否"
                    cell = action_cat_metrics[aname][mk][sv]
                    cell["total"] += 1
                    if is_eff:
                        cell["effective"] += 1
                        if is_ok:
                            cell["completed"] += 1
                elif isinstance(mv, (int, float)) and not isinstance(mv, bool):
                    fv = _safe_float(mv)
                    if fv is not None and -1e9 < fv < 1e9:
                        action_num_metrics[aname][mk].append(fv)
                elif isinstance(mv, str):
                    sv = mv.strip()
                    if 0 < len(sv) <= 48:
                        cell = action_cat_metrics[aname][mk][sv]
                        cell["total"] += 1
                        if is_eff:
                            cell["effective"] += 1
                            if is_ok:
                                cell["completed"] += 1

            fmode = str(m.get("mode") or FISHING_ACTION_TO_MODE.get(aname) or "")
            if fmode and fmode in fishing_mode_labels:
                _accumulate_fishing_bucket(fish_by_mode[fmode], dur_s or 0.0, m)
                _accumulate_fishing_bucket(fish_by_variant[_fishing_variant_key(fmode, m)], dur_s or 0.0, m)
                if fmode == "inland_lake":
                    sb = str(m.get("seg_backend") or "unknown").strip() or "unknown"
                    _accumulate_fishing_bucket(inland_by_backend[sb], dur_s or 0.0, m)
                    if "enable_sprint" in m:
                        sp = "直道疾跑开" if bool(m.get("enable_sprint")) else "全程步行"
                        _accumulate_fishing_bucket(inland_by_sprint[sp], dur_s or 0.0, m)

            if aname == "maapetit.tree_chopping":
                rstyle = str(m.get("route_style") or "line").strip().lower() or "line"
                _accumulate_tree_bucket(tree_by_style[rstyle], outcome, dur_s or 0.0, m)
                if rstyle in ("line", "white_line"):
                    det = str(m.get("line_detector") or "cv").strip().lower() or "cv"
                    _accumulate_tree_bucket(tree_line_by_detector[det], outcome, dur_s or 0.0, m)
                    sback = str(m.get("seg_backend") or ("cv" if det == "cv" else "unknown")).strip() or "cv"
                    _accumulate_tree_bucket(tree_line_by_backend[sback], outcome, dur_s or 0.0, m)

            if aname == "maapetit.recipe_explore":
                recipe_runs += 1
                if outcome == "completed":
                    recipe_completed += 1
                recipe_new_unlocked += max(0, _safe_int(m.get("new_unlocked"), 0))
                recipe_reused += max(0, _safe_int(m.get("reused_catalog"), 0))
                recipe_missed += max(0, _safe_int(m.get("missed_cards"), 0))
                rm = str(m.get("mode") or "unknown").strip()
                if rm:
                    recipe_modes[rm] += 1
                rsr = str(m.get("stop_reason") or "").strip()
                if rsr:
                    recipe_stops[rsr] += 1

            if aname == "maapetit.auto_recovery":
                recovery_runs += 1
                if outcome == "completed" or m.get("ok") is True:
                    recovery_ok += 1
                stg = str(m.get("failed_stage") or m.get("stage") or ("ok" if outcome == "completed" else "unknown")).strip()
                if stg:
                    recovery_stages[stg] += 1

        elif k == "navigate_route":
            mode = str(d.get("mode") or "unknown")
            out = str(d.get("outcome") or "unknown")
            nb = nav_modes[mode]
            if out in ("reached", "failed", "timeout", "map_track_failed"):
                nb[out] += 1
            else:
                nb["other"] += 1
            dur = _safe_float(d.get("duration_s"))
            if dur is not None and 0 <= dur < 3600:
                nb["durations"].append(dur)

        elif k == "rhythm_session":
            out = str(d.get("outcome") or "unknown")
            rhythm_outcomes[out] += 1
            rv = _safe_float(d.get("rounds"))
            if rv is not None:
                rhythm_rounds.append(rv)
            nv = _safe_float(d.get("notes_played"))
            if nv is not None:
                rhythm_notes.append(nv)
            bv = _safe_float(d.get("avg_bar_sec"))
            if bv is not None and bv > 0:
                rhythm_bars.append(bv)
            dv = _safe_float(d.get("duration_s"))
            if dv is not None and dv >= 0:
                rhythm_durs.append(dv)

        elif k == "assist_summary":
            assist_sessions += 1
            dur = _safe_float(d.get("duration_s"))
            if dur is not None and 0 <= dur < 86400 * 3:
                assist_duration_s += dur
            enabled = d.get("enabled")
            if isinstance(enabled, list):
                for mod in enabled:
                    assist_enabled[str(mod)] += 1
            for tkey in assist_trigger_labels:
                val = _safe_int(d.get(tkey), 0)
                if val > 0:
                    assist_triggers[tkey] += val

        elif k == "env_profile":
            env_samples += 1
            env_aspect[str(d.get("aspect") or "unknown")] += 1
            fwh = d.get("frame_wh")
            if isinstance(fwh, list) and len(fwh) == 2:
                env_res[f"{fwh[0]}×{fwh[1]}"] += 1
            gfx = d.get("gfx") if isinstance(d.get("gfx"), dict) else {}
            preset_key = str(gfx.get("preset", "unknown"))
            env_preset[gfx_preset_labels.get(preset_key, preset_key)] += 1
            hdr_val = d.get("hdr")
            hdr_label = "开启 HDR" if hdr_val is True else ("关闭 HDR" if hdr_val is False else "未知")
            env_hdr[hdr_label] += 1
            dpi = _safe_float(d.get("dpi_scale"))
            if dpi is not None and dpi != 0:
                env_dpi[f"{int(round(dpi * 100))}%"] += 1
            mons = d.get("monitors")
            if isinstance(mons, int) and not isinstance(mons, bool) and mons > 0:
                env_monitors[f"{mons} 屏"] += 1
            os_v = str(d.get("os") or "").strip().lower()
            if os_v:
                env_os[os_v] += 1
            os_maj = str(d.get("os_major") or "").strip().lower()
            if os_maj:
                env_os_major[os_maj] += 1
            cores = d.get("cpu_cores")
            if isinstance(cores, int) and not isinstance(cores, bool) and 1 <= cores <= 256:
                env_cpu_cores[f"{cores} 核"] += 1
            ort_p = str(d.get("ort_provider") or "").strip().lower()
            if ort_p:
                env_ort[ort_p] += 1
            for src_key, dest_list in (
                ("capture_ms_p50", env_cap_p50),
                ("capture_ms_p95", env_cap_p95),
                ("ocr_ms_p50", env_ocr_p50),
            ):
                fv = _safe_float(d.get(src_key))
                if fv is not None:
                    dest_list.append(fv)

    daily_trend = []
    for day in all_days:
        ds = day_stats[day]
        eff = ds["completed"] + ds["failed"] + ds["exception"]
        daily_trend.append({
            "date": day,
            "events": ds["events"],
            "unique_clients": len(ds["clients"]),
            "completed": ds["completed"],
            "failed": ds["failed"],
            "exception": ds["exception"],
            "stopped": ds["stopped"],
            "effective_runs": eff,
            "effective_success_rate": round(ds["completed"] / eff, 4) if eff else None,
        })

    matrix_versions = [v["version"] for v in versions_list if v["events"] >= 15][:6]
    matrix_versions_asc = list(reversed(matrix_versions))

    features = []
    for aname, fc in feat_counts.items():
        total = fc["completed"] + fc["failed"] + fc["exception"] + fc["stopped"] + fc["other"]
        eff = fc["completed"] + fc["failed"] + fc["exception"]
        eff_rate = round(fc["completed"] / eff, 4) if eff > 0 else None
        exc_rate = round(fc["exception"] / eff, 4) if eff > 0 else None
        stop_rate = round(fc["stopped"] / total, 4) if total > 0 else None
        durs = feat_durations.get(aname, [])
        label, category = action_meta(aname, catalog)

        if eff < 5:
            status = "low_sample"
        elif eff_rate is not None and eff_rate >= 0.85 and (exc_rate or 0) < 0.05:
            status = "healthy"
        elif eff_rate is not None and eff_rate >= 0.65 and (exc_rate or 0) < 0.10:
            status = "watch"
        else:
            status = "degraded"

        d_series = []
        for day in all_days:
            dc = feat_daily[aname].get(day)
            if dc:
                d_eff = dc["completed"] + dc["failed"] + dc["exception"]
                d_series.append({
                    "date": day,
                    "completed": dc["completed"],
                    "failed": dc["failed"],
                    "exception": dc["exception"],
                    "stopped": dc["stopped"],
                    "effective_runs": d_eff,
                    "rate": round(dc["completed"] / d_eff, 4) if d_eff > 0 else None,
                })
            else:
                d_series.append({
                    "date": day,
                    "completed": 0,
                    "failed": 0,
                    "exception": 0,
                    "stopped": 0,
                    "effective_runs": 0,
                    "rate": None,
                })

        ver_breakdown = []
        for v in matrix_versions:
            vc = matrix_counts.get(aname, {}).get(v)
            if not vc:
                continue
            v_eff = vc["completed"] + vc["failed"] + vc["exception"]
            v_tot = v_eff + vc["stopped"]
            if v_tot == 0:
                continue
            ver_breakdown.append({
                "version": v,
                "total": v_tot,
                "effective_runs": v_eff,
                "completed": vc["completed"],
                "failed": vc["failed"],
                "exception": vc["exception"],
                "stopped": vc["stopped"],
                "rate": round(vc["completed"] / v_eff, 4) if v_eff > 0 else None,
            })

        features.append({
            "action": aname,
            "label": label,
            "category": category,
            "total": total,
            "completed": fc["completed"],
            "failed": fc["failed"],
            "exception": fc["exception"],
            "stopped": fc["stopped"],
            "early_stop": fc["early_stop"],
            "effective_runs": eff,
            "effective_success_rate": eff_rate,
            "exception_rate": exc_rate,
            "stopped_rate": stop_rate,
            "duration_p50_s": _median(durs),
            "duration_avg_s": round(sum(durs) / len(durs), 1) if durs else None,
            "status": status,
            "daily_series": d_series,
            "by_version": ver_breakdown,
        })
    features.sort(key=lambda item: (-item["total"], item["action"]))

    top_matrix_actions = sorted(
        matrix_counts.keys(),
        key=lambda a: -sum(sum(vc.values()) for vc in matrix_counts[a].values()),
    )[:16]
    version_matrix_rows = []
    regression_alerts: list[dict[str, Any]] = []
    for aname in top_matrix_actions:
        label, category = action_meta(aname, catalog)
        cells = []
        prev_rate: float | None = None
        prev_ver: str | None = None
        for v in matrix_versions_asc:
            vc = matrix_counts[aname].get(v)
            if not vc:
                cells.append({"version": v, "effective_runs": 0, "total": 0, "rate": None, "exception_rate": None, "delta": None})
                continue
            v_eff = vc["completed"] + vc["failed"] + vc["exception"]
            v_tot = v_eff + vc["stopped"]
            v_rate = round(vc["completed"] / v_eff, 4) if v_eff > 0 else None
            v_exc = round(vc["exception"] / v_eff, 4) if v_eff > 0 else None
            delta = round(v_rate - prev_rate, 4) if (v_rate is not None and prev_rate is not None and v_eff >= 10) else None
            cells.append({
                "version": v,
                "total": v_tot,
                "effective_runs": v_eff,
                "completed": vc["completed"],
                "failed": vc["failed"],
                "exception": vc["exception"],
                "stopped": vc["stopped"],
                "rate": v_rate,
                "exception_rate": v_exc,
                "delta": delta,
            })
            if v_rate is not None and v_eff >= 10:
                if prev_rate is not None and prev_ver is not None and (v_rate - prev_rate) <= -0.10:
                    if v == matrix_versions_asc[-1] or v == (matrix_versions_asc[-2] if len(matrix_versions_asc) >= 2 else ""):
                        regression_alerts.append({
                            "type": "regression",
                            "severity": "critical" if (v_rate - prev_rate) <= -0.20 else "warn",
                            "action": aname,
                            "label": label,
                            "version": v,
                            "prev_version": prev_ver,
                            "rate": v_rate,
                            "prev_rate": prev_rate,
                            "delta": round(v_rate - prev_rate, 4),
                            "effective_runs": v_eff,
                            "message": f"{label} 在 {v} 有效成功率降至 {v_rate*100:.1f}%（较 {prev_ver} 的 {prev_rate*100:.1f}% 下降 {(prev_rate-v_rate)*100:.1f}pp，样本 {v_eff}）",
                        })
                prev_rate = v_rate
                prev_ver = v
        version_matrix_rows.append({"action": aname, "label": label, "category": category, "cells": cells})

    health_alerts: list[dict[str, Any]] = []
    for f in features:
        eff = f["effective_runs"]
        rate = f["effective_success_rate"]
        exc_rate = f["exception_rate"] or 0.0
        if eff >= 10 and rate is not None and rate < 0.70:
            health_alerts.append({
                "type": "low_success",
                "severity": "critical" if rate < 0.50 else "warn",
                "action": f["action"],
                "label": f["label"],
                "rate": rate,
                "effective_runs": eff,
                "message": f"{f['label']} 有效成功率仅 {rate*100:.1f}%（完成 {f['completed']} / 失败 {f['failed']} / 异常 {f['exception']}）",
            })
        elif eff >= 10 and exc_rate >= 0.08 and f["exception"] >= 5:
            health_alerts.append({
                "type": "high_exception",
                "severity": "warn",
                "action": f["action"],
                "label": f["label"],
                "exception_rate": exc_rate,
                "effective_runs": eff,
                "message": f"{f['label']} 异常率偏高 {exc_rate*100:.1f}%（异常 {f['exception']} / 有效 {eff}）",
            })
    health_alerts.extend(regression_alerts)
    health_alerts.sort(key=lambda a: (0 if a["severity"] == "critical" else 1, -a.get("effective_runs", 0)))

    fishing_modes_out = []
    canonical_fish_modes = ("coastal", "inland_lake", "bazaar_bridge", "spot")
    extra_fish_modes = sorted(k for k in fish_by_mode if k not in canonical_fish_modes)
    for mode_id in (*canonical_fish_modes, *extra_fish_modes):
        if mode_id not in fish_by_mode:
            continue
        item = _finalize_fishing_bucket(fish_by_mode[mode_id])
        item["mode"] = mode_id
        item["label"] = fishing_mode_labels.get(mode_id, mode_id)
        v_rows = []
        for v in matrix_versions_asc:
            if v in fish_mode_ver[mode_id]:
                vb = _finalize_fishing_bucket(fish_mode_ver[mode_id][v])
                if vb["active_sessions"] >= 2:
                    v_rows.append({
                        "version": v,
                        "active_sessions": vb["active_sessions"],
                        "total_catches": vb["total_catches"],
                        "catches_per_hour": vb["catches_per_hour"],
                        "median_catches_per_hour": vb["median_catches_per_hour"],
                        "cast_success_rate": vb["cast_success_rate"],
                    })
        item["by_version"] = v_rows
        fishing_modes_out.append(item)

    fishing_variants_out = []
    for vkey, vbucket in sorted(fish_by_variant.items(), key=lambda kv: -kv[1]["active_sessions"]):
        item = _finalize_fishing_bucket(vbucket)
        item["variant"] = vkey
        fishing_variants_out.append(item)

    nav_out = []
    for mode, nb in sorted(nav_modes.items(), key=lambda kv: -(kv[1]["reached"] + kv[1]["failed"] + kv[1]["timeout"] + kv[1]["map_track_failed"] + kv[1]["other"])):
        total = nb["reached"] + nb["failed"] + nb["timeout"] + nb["map_track_failed"] + nb["other"]
        nav_out.append({
            "mode": mode,
            "label": _resolve_catalog_label(nav_mode_labels, mode, NAV_MODE_ALIASES),
            "total": total,
            "reached": nb["reached"],
            "failed": nb["failed"],
            "timeout": nb["timeout"],
            "map_track_failed": nb["map_track_failed"],
            "other": nb["other"],
            "reach_rate": round(nb["reached"] / total, 4) if total else None,
            "duration_p50_s": _median(nb["durations"]),
        })

    rhythm_total = sum(rhythm_outcomes.values())
    rhythm_completed = rhythm_outcomes.get("completed", 0)
    rhythm_out = {
        "sessions": rhythm_total,
        "completed": rhythm_completed,
        "outcomes": dict(rhythm_outcomes),
        "completion_rate": round(rhythm_completed / rhythm_total, 4) if rhythm_total else None,
        "avg_rounds": round(sum(rhythm_rounds) / len(rhythm_rounds), 1) if rhythm_rounds else None,
        "avg_notes": round(sum(rhythm_notes) / len(rhythm_notes), 1) if rhythm_notes else None,
        "avg_bar_sec": round(sum(rhythm_bars) / len(rhythm_bars), 3) if rhythm_bars else None,
        "duration_p50_s": _median(rhythm_durs),
    }

    assist_out = {
        "sessions": assist_sessions,
        "total_duration_s": round(assist_duration_s, 1),
        "enabled_modules": [
            {
                "id": mid,
                "label": assist_module_labels.get(mid, mid),
                "sessions": cnt,
                "rate": round(cnt / assist_sessions, 4) if assist_sessions else 0.0,
            }
            for mid, cnt in sorted(assist_enabled.items(), key=lambda kv: -kv[1])
        ],
        "triggers": [
            {"id": tid, "label": assist_trigger_labels.get(tid, tid), "count": cnt}
            for tid, cnt in sorted(assist_triggers.items(), key=lambda kv: -kv[1])
        ],
    }

    env_out = {
        "samples": env_samples,
        "aspect": dict(sorted(env_aspect.items(), key=lambda kv: -kv[1])),
        "resolutions": dict(sorted(env_res.items(), key=lambda kv: -kv[1])[:10]),
        "gfx_preset": dict(sorted(env_preset.items(), key=lambda kv: -kv[1])),
        "hdr": dict(sorted(env_hdr.items(), key=lambda kv: -kv[1])),
        "dpi_scale": dict(sorted(env_dpi.items(), key=lambda kv: -kv[1])[:8]),
        "monitors": dict(sorted(env_monitors.items(), key=lambda kv: -kv[1])),
        "os": dict(sorted(env_os.items(), key=lambda kv: -kv[1])),
        "os_major": dict(sorted(env_os_major.items(), key=lambda kv: -kv[1])),
        "cpu_cores": dict(sorted(env_cpu_cores.items(), key=lambda kv: -kv[1])[:10]),
        "ort_provider": dict(sorted(env_ort.items(), key=lambda kv: -kv[1])),
        "capture_ms_p50_median": _median(env_cap_p50),
        "capture_ms_p95_median": _median(env_cap_p95),
        "ocr_ms_p50_median": _median(env_ocr_p50),
    }

    tree_style_labels = _catalog_labels(
        catalog,
        "tree_route_styles",
        {
            "white_line": "白线寻路",
            "grid": "网格树阵",
            "tiles": "彩色地砖（旧）",
            "blind": "双列蛇形盲砍",
            "unknown": "未标注",
        },
    )
    tree_det_labels = _catalog_labels(
        catalog,
        "tree_line_detectors",
        {"cv": "经典视觉 (cv)", "ai": "4 类 AI 分割 (ai)"},
    )
    tree_out = {
        "by_route_style": [
            {
                "id": sid,
                "label": _resolve_catalog_label(
                    tree_style_labels, sid, TREE_ROUTE_STYLE_ALIASES
                ),
                **_finalize_tree_bucket(b),
            }
            for sid, b in sorted(tree_by_style.items(), key=lambda kv: -kv[1]["sessions"])
        ],
        "white_line_ab": [
            {"detector": det, "label": tree_det_labels.get(det, det), **_finalize_tree_bucket(b)}
            for det, b in sorted(tree_line_by_detector.items(), key=lambda kv: (0 if kv[0] == "cv" else 1, kv[0]))
        ],
        "white_line_by_backend": [
            {"backend": sb, **_finalize_tree_bucket(b)}
            for sb, b in sorted(tree_line_by_backend.items(), key=lambda kv: -kv[1]["sessions"])
        ],
    }

    inland_breakdown = {
        "by_backend": [
            {"backend": sb, **_finalize_fishing_bucket(b)}
            for sb, b in sorted(inland_by_backend.items(), key=lambda kv: -kv[1]["sessions"])
        ],
        "by_sprint": [
            {"label": sp, **_finalize_fishing_bucket(b)}
            for sp, b in sorted(inland_by_sprint.items(), key=lambda kv: -kv[1]["sessions"])
        ],
    }

    recipe_out = {
        "runs": recipe_runs,
        "completed": recipe_completed,
        "completion_rate": round(recipe_completed / recipe_runs, 4) if recipe_runs else None,
        "new_unlocked": recipe_new_unlocked,
        "reused_catalog": recipe_reused,
        "missed_cards": recipe_missed,
        "modes": dict(sorted(recipe_modes.items(), key=lambda kv: -kv[1])),
        "stop_reasons": dict(sorted(recipe_stops.items(), key=lambda kv: -kv[1])),
    }

    recovery_out = {
        "runs": recovery_runs,
        "succeeded": recovery_ok,
        "success_rate": round(recovery_ok / recovery_runs, 4) if recovery_runs else None,
        "stages": dict(sorted(recovery_stages.items(), key=lambda kv: -kv[1])),
    }

    total_task_runs = total_completed + total_failed + total_exception + total_stopped
    total_eff_runs = total_completed + total_failed + total_exception

    metric_labels = catalog.get("metric_labels") if isinstance(catalog.get("metric_labels"), dict) else {}
    stop_labels = catalog.get("stop_reasons") if isinstance(catalog.get("stop_reasons"), dict) else {}

    action_details: dict[str, dict[str, Any]] = {}
    for aname in set(action_num_metrics.keys()) | set(action_cat_metrics.keys()):
        nums = [
            {
                "key": mk,
                "label": str(metric_labels.get(mk, mk)),
                "samples": len(vals),
                "sum": round(sum(vals), 1),
                "avg": round(sum(vals) / len(vals), 2),
                "p50": _median(vals),
            }
            for mk, vals in sorted(action_num_metrics[aname].items(), key=lambda kv: -len(kv[1]))
            if vals
        ]
        cats = []
        for mk, val_map in sorted(action_cat_metrics[aname].items(), key=lambda kv: -sum(x["total"] for x in kv[1].values())):
            if len(val_map) > 25:
                continue
            rows_cat = [
                {
                    "value": vk,
                    "label": str(stop_labels.get(vk, vk)) if mk in ("stop_reason", "cancel_reason") else vk,
                    "total": st["total"],
                    "effective": st["effective"],
                    "success_rate": round(st["completed"] / st["effective"], 4) if st["effective"] > 0 else None,
                }
                for vk, st in sorted(val_map.items(), key=lambda kv: -kv[1]["total"])[:10]
            ]
            cats.append({"key": mk, "label": str(metric_labels.get(mk, mk)), "values": rows_cat})
        if nums or cats:
            action_details[aname] = {"numeric": nums[:12], "categorical": cats[:8]}

    result: dict[str, Any] = {
        "overview": {
            "days": days,
            "version_filter": ver_filter,
            "include_unreleased": include_unreleased,
            "filtered_unreleased_events": filtered_unreleased_events,
            "date_range": [all_days[0], all_days[-1]] if all_days else [],
            "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "total_events": len(recs),
            "unique_clients": len(unique_clients),
            "by_kind": dict(by_kind),
            "task_runs": total_task_runs,
            "effective_runs": total_eff_runs,
            "completed": total_completed,
            "failed": total_failed,
            "exception": total_exception,
            "stopped": total_stopped,
            "effective_success_rate": round(total_completed / total_eff_runs, 4) if total_eff_runs else None,
            "exception_rate": round(total_exception / total_eff_runs, 4) if total_eff_runs else None,
            "stopped_rate": round(total_stopped / total_task_runs, 4) if total_task_runs else None,
        },
        "versions": versions_list,
        "daily_trend": daily_trend,
        "health_alerts": health_alerts[:12],
        "features": features,
        "action_details": action_details,
        "version_matrix": {"versions": matrix_versions_asc, "rows": version_matrix_rows},
        "fishing": {
            "by_mode": fishing_modes_out,
            "by_variant": fishing_variants_out[:16],
            "inland_breakdown": inland_breakdown,
        },
        "tree_chopping": tree_out,
        "recipe_explore": recipe_out,
        "auto_recovery": recovery_out,
        "navigation": nav_out,
        "rhythm": rhythm_out,
        "assist": assist_out,
        "env": env_out,
    }
    result["panels"] = build_dynamic_panels(result, catalog)
    return _sanitize_json_value(result)


async def get_release_diff(
    db: AsyncSession,
    *,
    days: int = 14,
    base_version: str = "",
    target_version: str = "",
    include_unreleased: bool = False,
) -> dict[str, Any]:
    days = max(1, min(30, int(days)))
    # Load the 30-day window once and reuse it for all three dashboards; the
    # previous implementation re-queried and re-deserialized every event 3x.
    catalog = await load_effective_catalog(db)
    window = await _load_window_events(db, days)
    preloaded = (window[0], window[1], window[2], catalog)

    all_dash = await get_dashboard(
        db,
        days=days,
        version="",
        include_unreleased=include_unreleased,
        _preloaded=preloaded,
    )
    versions = [v["version"] for v in all_dash.get("versions", []) if v.get("events", 0) >= 5]
    if not target_version and len(versions) >= 1:
        target_version = versions[0]
    if not base_version and len(versions) >= 2:
        base_version = next((v for v in versions if v != target_version), "")

    if not base_version or not target_version or base_version == target_version:
        return {
            "available": False,
            "versions": versions,
            "base_version": base_version,
            "target_version": target_version,
        }

    base_d = await get_dashboard(
        db,
        days=days,
        version=base_version,
        include_unreleased=include_unreleased,
        _preloaded=preloaded,
    )
    targ_d = await get_dashboard(
        db,
        days=days,
        version=target_version,
        include_unreleased=include_unreleased,
        _preloaded=preloaded,
    )

    def _delta(a: float | None, b: float | None, digits: int = 4) -> float | None:
        if a is None or b is None:
            return None
        return round(b - a, digits)

    b_ov, t_ov = base_d["overview"], targ_d["overview"]
    b_feats = {f["action"]: f for f in base_d["features"]}
    t_feats = {f["action"]: f for f in targ_d["features"]}

    feat_diffs = []
    for act in sorted(set(b_feats.keys()) | set(t_feats.keys())):
        bf = b_feats.get(act)
        tf = t_feats.get(act)
        label, cat = action_meta(act, catalog)
        b_rate = bf["effective_success_rate"] if bf else None
        t_rate = tf["effective_success_rate"] if tf else None
        b_eff = bf["effective_runs"] if bf else 0
        t_eff = tf["effective_runs"] if tf else 0
        if b_eff + t_eff < 3:
            continue
        feat_diffs.append({
            "action": act,
            "label": label,
            "category": cat,
            "base_runs": b_eff,
            "target_runs": t_eff,
            "base_rate": b_rate,
            "target_rate": t_rate,
            "rate_delta": _delta(b_rate, t_rate, 4),
            "base_dur_p50": bf["duration_p50_s"] if bf else None,
            "target_dur_p50": tf["duration_p50_s"] if tf else None,
        })
    feat_diffs.sort(key=lambda x: (0 if x["rate_delta"] is not None else 1, x["rate_delta"] if x["rate_delta"] is not None else 0.0))

    b_fish = {m["mode"]: m for m in base_d["fishing"]["by_mode"]}
    t_fish = {m["mode"]: m for m in targ_d["fishing"]["by_mode"]}
    fishing_mode_labels = _catalog_labels(catalog, "fishing_modes", FISHING_MODE_LABELS)
    fish_diffs = []
    canonical_fish_modes = ("coastal", "inland_lake", "bazaar_bridge", "spot")
    all_fish_modes = [
        *canonical_fish_modes,
        *sorted(k for k in (set(b_fish) | set(t_fish)) if k not in canonical_fish_modes),
    ]
    for mid in all_fish_modes:
        bm, tm = b_fish.get(mid), t_fish.get(mid)
        if not bm and not tm:
            continue
        fish_diffs.append({
            "mode": mid,
            "label": fishing_mode_labels.get(mid, mid),
            "base_sessions": bm["active_sessions"] if bm else 0,
            "target_sessions": tm["active_sessions"] if tm else 0,
            "base_cph": bm["catches_per_hour"] if bm else None,
            "target_cph": tm["catches_per_hour"] if tm else None,
            "cph_delta": _delta(bm["catches_per_hour"] if bm else None, tm["catches_per_hour"] if tm else None, 1),
            "base_cast_rate": bm["cast_success_rate"] if bm else None,
            "target_cast_rate": tm["cast_success_rate"] if tm else None,
            "cast_rate_delta": _delta(bm["cast_success_rate"] if bm else None, tm["cast_success_rate"] if tm else None, 4),
        })

    return {
        "available": True,
        "days": days,
        "versions": versions,
        "base_version": base_version,
        "target_version": target_version,
        "overview": {
            "base_events": b_ov["total_events"],
            "target_events": t_ov["total_events"],
            "base_clients": b_ov["unique_clients"],
            "target_clients": t_ov["unique_clients"],
            "base_rate": b_ov["effective_success_rate"],
            "target_rate": t_ov["effective_success_rate"],
            "rate_delta": _delta(b_ov["effective_success_rate"], t_ov["effective_success_rate"], 4),
            "base_exc_rate": b_ov["exception_rate"],
            "target_exc_rate": t_ov["exception_rate"],
            "exc_rate_delta": _delta(b_ov["exception_rate"], t_ov["exception_rate"], 4),
        },
        "features": feat_diffs,
        "fishing": fish_diffs,
    }


async def get_recent_failures(
    db: AsyncSession,
    *,
    days: int = 7,
    version: str = "",
    action: str = "",
    outcome: str = "all",
    include_unreleased: bool = False,
    limit: int = 80,
) -> dict[str, Any]:
    days = max(1, min(30, int(days)))
    limit = max(1, min(200, int(limit)))
    ver_filter = str(version or "").strip()
    act_filter = str(action or "").strip()
    out_filter = str(outcome or "all").strip().lower()
    wanted_outcomes = {out_filter} if out_filter in ("exception", "failed") else {"exception", "failed"}

    catalog = await load_effective_catalog(db)
    stop_labels = catalog.get("stop_reasons") if isinstance(catalog.get("stop_reasons"), dict) else {}

    today = utcnow().strftime("%Y-%m-%d")
    window_days = sorted(
        (
            await db.execute(
                select(TelemetryEvent.day_bucket)
                .where(TelemetryEvent.day_bucket <= today)
                .distinct()
                .order_by(desc(TelemetryEvent.day_bucket))
                .limit(days)
            )
        ).scalars().all()
    )
    if not window_days:
        return {"ok": True, "days": days, "total_shown": 0, "actions": [], "items": []}

    official = await _load_official_versions(db)

    # Filtering is pushed down to SQL: previously the whole 30-day window was
    # deserialized into Python (every event + JSON payload) just to keep a
    # handful of failure rows.
    base_conds = [
        TelemetryEvent.day_bucket.in_(window_days),
        TelemetryEvent.kind == "task_summary",
        TelemetryEvent.outcome.in_(sorted(wanted_outcomes)),
    ]
    if ver_filter:
        base_conds.append(TelemetryEvent.version == ver_filter)
    if not include_unreleased and official:
        variants: set[str] = set()
        for v in official:
            bare = normalize_version(v).lower()
            variants.add(bare)
            variants.add(f"v{bare}")
        base_conds.append(func.lower(TelemetryEvent.version).in_(sorted(variants)))

    facet_rows = (
        await db.execute(
            select(TelemetryEvent.action, func.count(TelemetryEvent.id))
            .where(*base_conds)
            .group_by(TelemetryEvent.action)
        )
    ).all()
    action_counts: dict[str, int] = defaultdict(int)
    for act_name, cnt in facet_rows:
        action_counts[str(act_name or "unknown")] += int(cnt)

    item_conds = list(base_conds)
    if act_filter:
        item_conds.append(TelemetryEvent.action == act_filter)
    rows = (
        await db.execute(
            select(TelemetryEvent)
            .where(*item_conds)
            .order_by(TelemetryEvent.ts.desc(), TelemetryEvent.id.desc())
            .limit(limit)
        )
    ).scalars().all()

    items: list[dict[str, Any]] = []
    for ev in rows:
        aname = ev.action or "unknown"
        d = ev.data if isinstance(ev.data, dict) else {}
        m = d.get("metrics") if isinstance(d.get("metrics"), dict) else {}
        sr = ev.stop_reason or str(m.get("stop_reason") or d.get("stop_reason") or "").strip()
        # Error strings originate from client logs: always sanitize before
        # returning them (paths, e-mails, IPs, UIDs).
        err_msg = sanitize_error_text(
            str(d.get("error") or d.get("error_type") or m.get("error") or "").strip(), 200
        )
        compact_metrics: dict[str, Any] = {}
        for mk, mv in list(m.items())[:12]:
            if isinstance(mv, bool) or (isinstance(mv, str) and len(mv) <= 48):
                compact_metrics[mk] = mv
            elif isinstance(mv, (int, float)):
                fv = _safe_float(mv)
                if fv is not None:
                    compact_metrics[mk] = fv
        label, cat = action_meta(aname, catalog)
        items.append({
            "ts": ev.ts.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "version": ev.version,
            "action": aname,
            "action_label": label,
            "category": cat,
            "outcome": ev.outcome,
            "duration_s": round(_safe_float(ev.duration_s, 0.0) or 0.0, 1),
            "stop_reason": sr,
            "stop_reason_label": str(stop_labels.get(sr, sr)) if sr else "",
            "error": err_msg,
            "metrics": compact_metrics,
        })

    facets_actions = [
        {"id": act, "label": action_meta(act, catalog)[0], "count": cnt}
        for act, cnt in sorted(action_counts.items(), key=lambda kv: -kv[1])[:25]
    ]
    return _sanitize_json_value({
        "ok": True,
        "days": days,
        "total_shown": len(items),
        "actions": facets_actions,
        "items": items,
    })
