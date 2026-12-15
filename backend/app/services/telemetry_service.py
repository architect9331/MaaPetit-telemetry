"""PostgreSQL-backed Telemetry ingestion and aggregation service (facade).

The implementation is split by concern:
- ``telemetry_common``: shared constants, parsing, sanitization helpers
- ``telemetry_ingest``: incremental JSONL ingestion and anonymous-client salt
- ``telemetry_buckets``: fishing/tree specialized bucket accumulators
- ``telemetry_dashboard``: dashboard aggregation, release diff, failure queries

This module keeps the historical public/private exports stable for API routes,
MCP handlers, scripts, and tests.
"""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.db.base import utcnow
from app.db.models import OfficialRelease, TelemetryEvent
from app.services.github_service import normalize_version
from app.services.panel_service import load_effective_catalog
from app.services.telemetry_buckets import (
    _accumulate_fishing_bucket,
    _accumulate_tree_bucket,
    _finalize_fishing_bucket,
    _finalize_tree_bucket,
    _fishing_variant_key,
    _new_fishing_bucket,
    _new_tree_bucket,
)
from app.services.telemetry_common import (
    ACTION_META,
    ASSIST_MODULE_LABELS,
    ASSIST_TRIGGER_LABELS,
    FISHING_ACTION_TO_MODE,
    FISHING_MODE_LABELS,
    GFX_PRESET_LABELS,
    NAV_MODE_ALIASES,
    NAV_MODE_LABELS,
    NOISE_ACTIONS,
    TREE_ROUTE_STYLE_ALIASES,
    _catalog_labels,
    _fmt_day_from_stem,
    _is_valid_day,
    _median,
    _parse_ts,
    _resolve_catalog_label,
    _safe_float,
    _safe_int,
    _sanitize_json_value,
    _server_day_for_file,
    action_meta,
    parse_semver_key,
)
from app.services.telemetry_dashboard import (
    _load_official_versions,
    build_dashboard_from_loaded,
    filter_dashboard_for_tier,
    get_recent_failures,
)
from app.services.telemetry_ingest import (
    _ANON_CLIENT_SALT,
    _ANON_SALT_CACHE,
    _INGEST_CHUNK,
    _bulk_insert_events,
    _existing_event_hashes,
    _is_pg,
    _line_is_complete,
    _load_locked_checkpoint,
    _persist_anon_client_salt,
    _read_salt_file,
    _read_telemetry_file_batch,
    ingest_telemetry_dir as _ingest_telemetry_dir_impl,
)

logger = logging.getLogger(__name__)

__all__ = [
    "NOISE_ACTIONS",
    "ACTION_META",
    "FISHING_ACTION_TO_MODE",
    "FISHING_MODE_LABELS",
    "NAV_MODE_LABELS",
    "NAV_MODE_ALIASES",
    "TREE_ROUTE_STYLE_ALIASES",
    "ASSIST_MODULE_LABELS",
    "ASSIST_TRIGGER_LABELS",
    "GFX_PRESET_LABELS",
    "parse_semver_key",
    "action_meta",
    "_median",
    "_safe_float",
    "_safe_int",
    "_sanitize_json_value",
    "_catalog_labels",
    "_resolve_catalog_label",
    "_is_valid_day",
    "_server_day_for_file",
    "_ANON_CLIENT_SALT",
    "_ANON_SALT_CACHE",
    "_read_salt_file",
    "_persist_anon_client_salt",
    "_fmt_day_from_stem",
    "_parse_ts",
    "_INGEST_CHUNK",
    "_is_pg",
    "_line_is_complete",
    "_load_locked_checkpoint",
    "_existing_event_hashes",
    "_bulk_insert_events",
    "_read_telemetry_file_batch",
    "ingest_telemetry_dir",
    "_new_fishing_bucket",
    "_accumulate_fishing_bucket",
    "_finalize_fishing_bucket",
    "_fishing_variant_key",
    "_new_tree_bucket",
    "_accumulate_tree_bucket",
    "_finalize_tree_bucket",
    "filter_dashboard_for_tier",
    "_load_official_versions",
    "_load_window_events",
    "get_dashboard",
    "get_release_diff",
    "get_recent_failures",
]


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


async def ingest_telemetry_dir(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    """Incrementally ingest ``telemetry_dir/*.jsonl`` (delegates to telemetry_ingest)."""
    return await _ingest_telemetry_dir_impl(
        db, settings, salt_fn=_persist_anon_client_salt
    )


async def get_dashboard(
    db: AsyncSession,
    *,
    days: int = 7,
    version: str = "",
    include_unreleased: bool = False,
    _preloaded: tuple[list[str], list[TelemetryEvent], set[str], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if _preloaded is not None:
        # Reuse an already-loaded window (see get_release_diff) instead of hitting
        # the database and re-deserializing every event a second/third time.
        all_days, raw_events, official_versions, catalog = _preloaded
    else:
        catalog = await load_effective_catalog(db)
        all_days, raw_events, official_versions = await _load_window_events(db, days)
    return build_dashboard_from_loaded(
        days=days,
        version=version,
        include_unreleased=include_unreleased,
        all_days=all_days,
        raw_events=raw_events,
        official_versions=official_versions,
        catalog=catalog,
    )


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
