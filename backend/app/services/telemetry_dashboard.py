"""Dashboard aggregation, release diff helpers, and failure query builders."""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timezone
import logging
from typing import Any

from sqlalchemy import desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import sanitize_error_text
from app.db.base import utcnow
from app.db.models import OfficialRelease, TelemetryEvent
from app.services.github_service import normalize_version
from app.services.panel_service import build_dynamic_panels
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
    ASSIST_MODULE_LABELS,
    ASSIST_TRIGGER_LABELS,
    FISHING_ACTION_TO_MODE,
    FISHING_MODE_LABELS,
    GFX_PRESET_LABELS,
    NAV_MODE_ALIASES,
    NAV_MODE_LABELS,
    TREE_ROUTE_STYLE_ALIASES,
    _catalog_labels,
    _median,
    _resolve_catalog_label,
    _safe_float,
    _safe_int,
    _sanitize_json_value,
    action_meta,
    parse_semver_key,
)

logger = logging.getLogger(__name__)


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


def _build_version_overview(
    events: list[TelemetryEvent],
    fishing_mode_labels: dict[str, str],
) -> dict[str, Any]:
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

    matrix_versions = [v["version"] for v in versions_list if v["events"] >= 15][:6]
    matrix_versions_asc = list(reversed(matrix_versions))
    return {
        "versions_list": versions_list,
        "matrix_counts": matrix_counts,
        "matrix_versions": matrix_versions,
        "matrix_versions_asc": matrix_versions_asc,
        "fish_mode_ver": fish_mode_ver,
    }


def _empty_dashboard_aggregates(all_days: list[str]) -> dict[str, Any]:
    return {
        "by_kind": defaultdict(int),
        "unique_clients": set(),
        "day_stats": {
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
        },
        "feat_counts": defaultdict(
            lambda: {"completed": 0, "failed": 0, "exception": 0, "stopped": 0, "early_stop": 0, "other": 0}
        ),
        "feat_durations": defaultdict(list),
        "feat_daily": defaultdict(
            lambda: defaultdict(lambda: {"completed": 0, "failed": 0, "exception": 0, "stopped": 0})
        ),
        "action_num_metrics": defaultdict(lambda: defaultdict(list)),
        "action_cat_metrics": defaultdict(
            lambda: defaultdict(lambda: defaultdict(lambda: {"total": 0, "completed": 0, "effective": 0}))
        ),
        "fish_by_mode": defaultdict(_new_fishing_bucket),
        "fish_by_variant": defaultdict(_new_fishing_bucket),
        "inland_by_backend": defaultdict(_new_fishing_bucket),
        "inland_by_sprint": defaultdict(_new_fishing_bucket),
        "tree_by_style": defaultdict(_new_tree_bucket),
        "tree_line_by_detector": defaultdict(_new_tree_bucket),
        "tree_line_by_backend": defaultdict(_new_tree_bucket),
        "recipe_runs": 0,
        "recipe_completed": 0,
        "recipe_new_unlocked": 0,
        "recipe_reused": 0,
        "recipe_missed": 0,
        "recipe_modes": defaultdict(int),
        "recipe_stops": defaultdict(int),
        "recovery_runs": 0,
        "recovery_ok": 0,
        "recovery_stages": defaultdict(int),
        "nav_modes": defaultdict(
            lambda: {"reached": 0, "failed": 0, "timeout": 0, "map_track_failed": 0, "other": 0, "durations": []}
        ),
        "rhythm_outcomes": defaultdict(int),
        "rhythm_rounds": [],
        "rhythm_notes": [],
        "rhythm_bars": [],
        "rhythm_durs": [],
        "assist_sessions": 0,
        "assist_duration_s": 0.0,
        "assist_enabled": defaultdict(int),
        "assist_triggers": defaultdict(int),
        "env_samples": 0,
        "env_aspect": defaultdict(int),
        "env_res": defaultdict(int),
        "env_preset": defaultdict(int),
        "env_hdr": defaultdict(int),
        "env_dpi": defaultdict(int),
        "env_monitors": defaultdict(int),
        "env_os": defaultdict(int),
        "env_os_major": defaultdict(int),
        "env_cpu_cores": defaultdict(int),
        "env_ort": defaultdict(int),
        "env_cap_p50": [],
        "env_cap_p95": [],
        "env_ocr_p50": [],
        "total_completed": 0,
        "total_failed": 0,
        "total_exception": 0,
        "total_stopped": 0,
    }


def _aggregate_events(
    recs: list[TelemetryEvent],
    all_days: list[str],
    fishing_mode_labels: dict[str, str],
    assist_trigger_labels: dict[str, str],
    gfx_preset_labels: dict[str, str],
) -> dict[str, Any]:
    agg = _empty_dashboard_aggregates(all_days)
    by_kind = agg["by_kind"]
    unique_clients = agg["unique_clients"]
    day_stats = agg["day_stats"]
    feat_counts = agg["feat_counts"]
    feat_durations = agg["feat_durations"]
    feat_daily = agg["feat_daily"]
    action_num_metrics = agg["action_num_metrics"]
    action_cat_metrics = agg["action_cat_metrics"]
    fish_by_mode = agg["fish_by_mode"]
    fish_by_variant = agg["fish_by_variant"]
    inland_by_backend = agg["inland_by_backend"]
    inland_by_sprint = agg["inland_by_sprint"]
    tree_by_style = agg["tree_by_style"]
    tree_line_by_detector = agg["tree_line_by_detector"]
    tree_line_by_backend = agg["tree_line_by_backend"]
    recipe_modes = agg["recipe_modes"]
    recipe_stops = agg["recipe_stops"]
    recovery_stages = agg["recovery_stages"]
    nav_modes = agg["nav_modes"]
    rhythm_outcomes = agg["rhythm_outcomes"]
    rhythm_rounds = agg["rhythm_rounds"]
    rhythm_notes = agg["rhythm_notes"]
    rhythm_bars = agg["rhythm_bars"]
    rhythm_durs = agg["rhythm_durs"]
    assist_enabled = agg["assist_enabled"]
    assist_triggers = agg["assist_triggers"]
    env_aspect = agg["env_aspect"]
    env_res = agg["env_res"]
    env_preset = agg["env_preset"]
    env_hdr = agg["env_hdr"]
    env_dpi = agg["env_dpi"]
    env_monitors = agg["env_monitors"]
    env_os = agg["env_os"]
    env_os_major = agg["env_os_major"]
    env_cpu_cores = agg["env_cpu_cores"]
    env_ort = agg["env_ort"]
    env_cap_p50 = agg["env_cap_p50"]
    env_cap_p95 = agg["env_cap_p95"]
    env_ocr_p50 = agg["env_ocr_p50"]

    recipe_runs = 0
    recipe_completed = 0
    recipe_new_unlocked = 0
    recipe_reused = 0
    recipe_missed = 0
    recovery_runs = 0
    recovery_ok = 0
    assist_sessions = 0
    assist_duration_s = 0.0
    env_samples = 0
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

    agg.update({
        "recipe_runs": recipe_runs,
        "recipe_completed": recipe_completed,
        "recipe_new_unlocked": recipe_new_unlocked,
        "recipe_reused": recipe_reused,
        "recipe_missed": recipe_missed,
        "recovery_runs": recovery_runs,
        "recovery_ok": recovery_ok,
        "assist_sessions": assist_sessions,
        "assist_duration_s": assist_duration_s,
        "env_samples": env_samples,
        "total_completed": total_completed,
        "total_failed": total_failed,
        "total_exception": total_exception,
        "total_stopped": total_stopped,
    })
    return agg


def _build_daily_trend(all_days: list[str], day_stats: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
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
    return daily_trend


def _build_features(
    catalog: dict[str, Any],
    agg: dict[str, Any],
    all_days: list[str],
    matrix_versions: list[str],
    matrix_counts: dict[str, dict[str, dict[str, int]]],
) -> list[dict[str, Any]]:
    feat_counts = agg["feat_counts"]
    feat_durations = agg["feat_durations"]
    feat_daily = agg["feat_daily"]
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
    return features


def _build_version_matrix(
    catalog: dict[str, Any],
    matrix_counts: dict[str, dict[str, dict[str, int]]],
    matrix_versions_asc: list[str],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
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
    return version_matrix_rows, regression_alerts


def _build_health_alerts(
    features: list[dict[str, Any]],
    regression_alerts: list[dict[str, Any]],
) -> list[dict[str, Any]]:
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
    return health_alerts


def _build_fishing_section(
    agg: dict[str, Any],
    fish_mode_ver: dict[str, dict[str, dict[str, Any]]],
    matrix_versions_asc: list[str],
    fishing_mode_labels: dict[str, str],
) -> dict[str, Any]:
    fish_by_mode = agg["fish_by_mode"]
    fish_by_variant = agg["fish_by_variant"]
    inland_by_backend = agg["inland_by_backend"]
    inland_by_sprint = agg["inland_by_sprint"]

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
    return {
        "by_mode": fishing_modes_out,
        "by_variant": fishing_variants_out[:16],
        "inland_breakdown": inland_breakdown,
    }


def _build_tree_section(catalog: dict[str, Any], agg: dict[str, Any]) -> dict[str, Any]:
    tree_by_style = agg["tree_by_style"]
    tree_line_by_detector = agg["tree_line_by_detector"]
    tree_line_by_backend = agg["tree_line_by_backend"]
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
    return {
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


def _build_nav_section(
    nav_modes: dict[str, dict[str, Any]],
    nav_mode_labels: dict[str, str],
) -> list[dict[str, Any]]:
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
    return nav_out


def _build_rhythm_section(agg: dict[str, Any]) -> dict[str, Any]:
    rhythm_outcomes = agg["rhythm_outcomes"]
    rhythm_rounds = agg["rhythm_rounds"]
    rhythm_notes = agg["rhythm_notes"]
    rhythm_bars = agg["rhythm_bars"]
    rhythm_durs = agg["rhythm_durs"]
    rhythm_total = sum(rhythm_outcomes.values())
    rhythm_completed = rhythm_outcomes.get("completed", 0)
    return {
        "sessions": rhythm_total,
        "completed": rhythm_completed,
        "outcomes": dict(rhythm_outcomes),
        "completion_rate": round(rhythm_completed / rhythm_total, 4) if rhythm_total else None,
        "avg_rounds": round(sum(rhythm_rounds) / len(rhythm_rounds), 1) if rhythm_rounds else None,
        "avg_notes": round(sum(rhythm_notes) / len(rhythm_notes), 1) if rhythm_notes else None,
        "avg_bar_sec": round(sum(rhythm_bars) / len(rhythm_bars), 3) if rhythm_bars else None,
        "duration_p50_s": _median(rhythm_durs),
    }


def _build_assist_section(
    agg: dict[str, Any],
    assist_module_labels: dict[str, str],
    assist_trigger_labels: dict[str, str],
) -> dict[str, Any]:
    assist_sessions = agg["assist_sessions"]
    return {
        "sessions": assist_sessions,
        "total_duration_s": round(agg["assist_duration_s"], 1),
        "enabled_modules": [
            {
                "id": mid,
                "label": assist_module_labels.get(mid, mid),
                "sessions": cnt,
                "rate": round(cnt / assist_sessions, 4) if assist_sessions else 0.0,
            }
            for mid, cnt in sorted(agg["assist_enabled"].items(), key=lambda kv: -kv[1])
        ],
        "triggers": [
            {"id": tid, "label": assist_trigger_labels.get(tid, tid), "count": cnt}
            for tid, cnt in sorted(agg["assist_triggers"].items(), key=lambda kv: -kv[1])
        ],
    }


def _build_env_section(agg: dict[str, Any]) -> dict[str, Any]:
    return {
        "samples": agg["env_samples"],
        "aspect": dict(sorted(agg["env_aspect"].items(), key=lambda kv: -kv[1])),
        "resolutions": dict(sorted(agg["env_res"].items(), key=lambda kv: -kv[1])[:10]),
        "gfx_preset": dict(sorted(agg["env_preset"].items(), key=lambda kv: -kv[1])),
        "hdr": dict(sorted(agg["env_hdr"].items(), key=lambda kv: -kv[1])),
        "dpi_scale": dict(sorted(agg["env_dpi"].items(), key=lambda kv: -kv[1])[:8]),
        "monitors": dict(sorted(agg["env_monitors"].items(), key=lambda kv: -kv[1])),
        "os": dict(sorted(agg["env_os"].items(), key=lambda kv: -kv[1])),
        "os_major": dict(sorted(agg["env_os_major"].items(), key=lambda kv: -kv[1])),
        "cpu_cores": dict(sorted(agg["env_cpu_cores"].items(), key=lambda kv: -kv[1])[:10]),
        "ort_provider": dict(sorted(agg["env_ort"].items(), key=lambda kv: -kv[1])),
        "capture_ms_p50_median": _median(agg["env_cap_p50"]),
        "capture_ms_p95_median": _median(agg["env_cap_p95"]),
        "ocr_ms_p50_median": _median(agg["env_ocr_p50"]),
    }


def _build_recipe_section(agg: dict[str, Any]) -> dict[str, Any]:
    recipe_runs = agg["recipe_runs"]
    recipe_completed = agg["recipe_completed"]
    return {
        "runs": recipe_runs,
        "completed": recipe_completed,
        "completion_rate": round(recipe_completed / recipe_runs, 4) if recipe_runs else None,
        "new_unlocked": agg["recipe_new_unlocked"],
        "reused_catalog": agg["recipe_reused"],
        "missed_cards": agg["recipe_missed"],
        "modes": dict(sorted(agg["recipe_modes"].items(), key=lambda kv: -kv[1])),
        "stop_reasons": dict(sorted(agg["recipe_stops"].items(), key=lambda kv: -kv[1])),
    }


def _build_recovery_section(agg: dict[str, Any]) -> dict[str, Any]:
    recovery_runs = agg["recovery_runs"]
    recovery_ok = agg["recovery_ok"]
    return {
        "runs": recovery_runs,
        "succeeded": recovery_ok,
        "success_rate": round(recovery_ok / recovery_runs, 4) if recovery_runs else None,
        "stages": dict(sorted(agg["recovery_stages"].items(), key=lambda kv: -kv[1])),
    }


def _build_action_details(catalog: dict[str, Any], agg: dict[str, Any]) -> dict[str, dict[str, Any]]:
    action_num_metrics = agg["action_num_metrics"]
    action_cat_metrics = agg["action_cat_metrics"]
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
    return action_details


def build_dashboard_from_loaded(
    *,
    days: int,
    version: str,
    include_unreleased: bool,
    all_days: list[str],
    raw_events: list[TelemetryEvent],
    official_versions: set[str],
    catalog: dict[str, Any],
) -> dict[str, Any]:
    days = max(1, min(30, int(days)))
    ver_filter = str(version or "").strip()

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

    fishing_mode_labels = _catalog_labels(catalog, "fishing_modes", FISHING_MODE_LABELS)
    nav_mode_labels = _catalog_labels(catalog, "nav_modes", NAV_MODE_LABELS)
    assist_module_labels = _catalog_labels(catalog, "assist_modules", ASSIST_MODULE_LABELS)
    assist_trigger_labels = _catalog_labels(catalog, "assist_triggers", ASSIST_TRIGGER_LABELS)
    gfx_preset_labels = _catalog_labels(catalog, "gfx_presets", GFX_PRESET_LABELS)

    version_overview = _build_version_overview(events, fishing_mode_labels)
    versions_list = version_overview["versions_list"]
    matrix_versions = version_overview["matrix_versions"]
    matrix_versions_asc = version_overview["matrix_versions_asc"]
    matrix_counts = version_overview["matrix_counts"]
    fish_mode_ver = version_overview["fish_mode_ver"]

    recs = [ev for ev in events if (ev.version or "0.0.0") == ver_filter] if ver_filter else events
    agg = _aggregate_events(
        recs, all_days, fishing_mode_labels, assist_trigger_labels, gfx_preset_labels
    )

    daily_trend = _build_daily_trend(all_days, agg["day_stats"])
    features = _build_features(catalog, agg, all_days, matrix_versions, matrix_counts)
    version_matrix_rows, regression_alerts = _build_version_matrix(
        catalog, matrix_counts, matrix_versions_asc
    )
    health_alerts = _build_health_alerts(features, regression_alerts)
    fishing_out = _build_fishing_section(agg, fish_mode_ver, matrix_versions_asc, fishing_mode_labels)
    tree_out = _build_tree_section(catalog, agg)
    nav_out = _build_nav_section(agg["nav_modes"], nav_mode_labels)
    rhythm_out = _build_rhythm_section(agg)
    assist_out = _build_assist_section(agg, assist_module_labels, assist_trigger_labels)
    env_out = _build_env_section(agg)
    recipe_out = _build_recipe_section(agg)
    recovery_out = _build_recovery_section(agg)
    action_details = _build_action_details(catalog, agg)

    total_completed = agg["total_completed"]
    total_failed = agg["total_failed"]
    total_exception = agg["total_exception"]
    total_stopped = agg["total_stopped"]
    total_task_runs = total_completed + total_failed + total_exception + total_stopped
    total_eff_runs = total_completed + total_failed + total_exception

    result: dict[str, Any] = {
        "overview": {
            "days": days,
            "version_filter": ver_filter,
            "include_unreleased": include_unreleased,
            "filtered_unreleased_events": filtered_unreleased_events,
            "date_range": [all_days[0], all_days[-1]] if all_days else [],
            "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "total_events": len(recs),
            "unique_clients": len(agg["unique_clients"]),
            "by_kind": dict(agg["by_kind"]),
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
        "fishing": fishing_out,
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

    from app.services.panel_service import load_effective_catalog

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
