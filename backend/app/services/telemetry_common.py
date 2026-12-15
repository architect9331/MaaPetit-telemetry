"""Shared constants and low-level helpers for telemetry ingestion and aggregation."""

from __future__ import annotations

from datetime import datetime, timezone
import math
from pathlib import Path
import re
from typing import Any

from app.db.base import utcnow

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
