"""Specialized fishing and tree-chopping bucket accumulators."""

from __future__ import annotations

from collections import defaultdict
from typing import Any

from app.services.telemetry_common import _median, _safe_float, _safe_int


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
