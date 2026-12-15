"""Schema-driven dashboard panel builder with DB catalog override support."""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import CatalogOverride

CATALOG_PATH = Path(__file__).resolve().parent.parent / "data" / "telemetry_catalog.json"

# Internal policy rows share the override table but are not user-facing catalog
# sections; never leak them through the catalog API/dashboard.
RESERVED_CATALOG_SECTIONS = frozenset({"rbac_policy", "mcp_policy"})

_CATALOG_CACHE: tuple[tuple[int, int], dict[str, Any]] | None = None


def load_base_catalog() -> dict[str, Any]:
    """Read the base catalog, cached by (mtime_ns, size) and returned as a copy."""
    global _CATALOG_CACHE
    if not CATALOG_PATH.is_file():
        return {}
    try:
        st = CATALOG_PATH.stat()
        cache_key = (st.st_mtime_ns, st.st_size)
        if _CATALOG_CACHE is not None and _CATALOG_CACHE[0] == cache_key:
            return copy.deepcopy(_CATALOG_CACHE[1])
        data = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
        result = data if isinstance(data, dict) else {}
        _CATALOG_CACHE = (cache_key, result)
        return copy.deepcopy(result)
    except Exception:
        return {}


async def load_effective_catalog(db: AsyncSession) -> dict[str, Any]:
    base = await asyncio.to_thread(load_base_catalog)
    merged: dict[str, Any] = {
        k: copy.deepcopy(v)
        for k, v in base.items()
        if k not in RESERVED_CATALOG_SECTIONS
    }
    rows = (await db.execute(select(CatalogOverride))).scalars().all()
    for r in rows:
        if r.section in RESERVED_CATALOG_SECTIONS:
            continue
        sec = merged.setdefault(r.section, {})
        if isinstance(sec, dict):
            sec[r.key] = r.value
    return merged


def _fmt_pct(v: float | None, digits: int = 1) -> str:
    if v is None:
        return "—"
    return f"{v * 100:.{digits}f}%"


def _fmt_num(v: int | float | None) -> str:
    if v is None:
        return "—"
    if isinstance(v, float):
        return f"{v:,.1f}"
    return f"{v:,}"


def _label(catalog: dict[str, Any], section: str, key: str, default: str | None = None) -> str:
    mp = catalog.get(section)
    if isinstance(mp, dict) and key in mp:
        val = mp[key]
        if isinstance(val, dict):
            return str(val.get("label") or key)
        return str(val)
    return default if default is not None else key


def _build_fishing_panel(fishing: dict[str, Any], catalog: dict[str, Any]) -> dict[str, Any] | None:
    by_mode = fishing.get("by_mode") or []
    by_variant = fishing.get("by_variant") or []
    inland = fishing.get("inland_breakdown") or {}
    if not by_mode:
        return None

    widgets: list[dict[str, Any]] = []
    mode_cards = []
    for m in by_mode:
        cph = m.get("catches_per_hour")
        dur_h = round(float(m.get("total_duration_s") or 0) / 3600.0, 1)
        mode_cards.append({
            "title": m.get("label") or m.get("mode"),
            "badge": f"{_fmt_num(m.get('active_sessions', 0))} 有效场次",
            "badge_tone": "accent" if m.get("mode") in ("coastal", "inland_lake") else "muted",
            "metrics": [
                {"label": "每小时钓获", "value": f"{cph} 条/h" if cph is not None else "—", "highlight": True},
                {"label": "抛竿上鱼率", "value": _fmt_pct(m.get("cast_success_rate"))},
                {"label": "均耗", "value": f"{m['sec_per_catch']}s/条" if m.get("sec_per_catch") is not None else "—"},
            ],
            "footnotes": [
                f"总钓获 {_fmt_num(m.get('total_catches', 0))}",
                f"金鱼占比 {_fmt_pct(m.get('gold_ratio'))}",
                f"总时长 {dur_h}h",
            ],
        })
    widgets.append({
        "type": "comparison_cards",
        "title": "钓鱼模式效率总览",
        "subtitle": "覆盖海岸巡逻、鱼塘自动钓鱼、星空街市绕桥与定点钓鱼",
        "columns": 2,
        "cards": mode_cards,
    })

    all_vers: list[str] = []
    for m in by_mode:
        for row in m.get("by_version") or []:
            v = str(row.get("version") or "")
            if v and v not in all_vers:
                all_vers.append(v)
    if all_vers:
        series = []
        for m in by_mode:
            vmap = {str(r.get("version")): r.get("catches_per_hour") for r in (m.get("by_version") or [])}
            series.append({
                "name": m.get("label") or m.get("mode"),
                "data": [vmap.get(v) for v in all_vers],
            })
        widgets.append({
            "type": "chart",
            "span": 2,
            "chart_type": "line",
            "title": "各已发布版本每小时钓获趋势",
            "subtitle": "跨版本观察海岸、鱼塘与街市绕桥钓鱼效率演进（已自动过滤未发布版本）",
            "y_label": "条/小时",
            "x": all_vers,
            "series": series,
        })

    top_mode = by_mode[0]
    cancel_items = [
        {"label": _label(catalog, "stop_reasons", k), "value": int(v)}
        for k, v in list((top_mode.get("cancel_reasons") or {}).items())[:8]
    ]
    if cancel_items:
        widgets.append({
            "type": "bar_list",
            "title": f"{top_mode.get('label', '主模式')} · 瞄准取消原因 Top 8",
            "subtitle": "自动按频次降序统计",
            "items": cancel_items,
        })

    loss_items = [
        {"label": k, "value": int(v)}
        for k, v in list((top_mode.get("losses") or {}).items())[:8]
    ]
    if loss_items:
        widgets.append({
            "type": "bar_list",
            "title": f"{top_mode.get('label', '主模式')} · 过程损耗分布",
            "subtitle": "绕行、掉头、空竿与脱钩统计",
            "items": loss_items,
        })

    inland_rows = []
    for bk in inland.get("by_backend") or []:
        inland_rows.append({
            "group": f"鱼塘后端 · {bk.get('backend')}",
            "sessions": bk.get("active_sessions", 0),
            "catches": bk.get("total_catches", 0),
            "cph": f"{bk['catches_per_hour']} 条/h" if bk.get("catches_per_hour") is not None else "—",
            "cast_rate": _fmt_pct(bk.get("cast_success_rate")),
        })
    for sp in inland.get("by_sprint") or []:
        inland_rows.append({
            "group": f"鱼塘疾跑 · {sp.get('label')}",
            "sessions": sp.get("active_sessions", 0),
            "catches": sp.get("total_catches", 0),
            "cph": f"{sp['catches_per_hour']} 条/h" if sp.get("catches_per_hour") is not None else "—",
            "cast_rate": _fmt_pct(sp.get("cast_success_rate")),
        })
    for vrow in by_variant[:10]:
        inland_rows.append({
            "group": vrow.get("variant") or "—",
            "sessions": vrow.get("active_sessions", 0),
            "catches": vrow.get("total_catches", 0),
            "cph": f"{vrow['catches_per_hour']} 条/h" if vrow.get("catches_per_hour") is not None else "—",
            "cast_rate": _fmt_pct(vrow.get("cast_success_rate")),
        })
    if inland_rows:
        widgets.append({
            "type": "table",
            "span": 2,
            "title": "策略变体与鱼塘细分拆解",
            "subtitle": "含鱼塘推理后端、疾跑开关及各品质/策略变体对比",
            "columns": [
                {"key": "group", "label": "配置 / 策略变体", "align": "left"},
                {"key": "sessions", "label": "有效场次", "align": "right"},
                {"key": "catches", "label": "总钓获", "align": "right"},
                {"key": "cph", "label": "每小时钓获", "align": "right"},
                {"key": "cast_rate", "label": "抛竿上鱼率", "align": "right"},
            ],
            "rows": inland_rows,
        })

    return {
        "id": "fishing",
        "title": "钓鱼漏斗专题",
        "subtitle": "海岸 / 鱼塘 / 星空街市 / 定点多模式效率与损耗分析",
        "badge": "L2",
        "min_rank": 2,
        "widgets": widgets,
    }


def _build_tree_panel(tree: dict[str, Any], catalog: dict[str, Any]) -> dict[str, Any] | None:
    ab = tree.get("white_line_ab") or []
    backends = tree.get("white_line_by_backend") or []
    styles = tree.get("by_route_style") or []
    if not ab and not styles:
        return None

    widgets: list[dict[str, Any]] = []
    if ab:
        cards = []
        for b in ab:
            is_ai = b.get("detector") == "ai"
            sr = b.get("stop_reasons") or {}
            lost = int(sr.get("line_lost") or 0) + int(sr.get("no_start_line") or 0)
            sess = int(b.get("sessions") or 0)
            lost_rate = lost / sess if sess > 0 else None
            obs = b.get("observe_ms_p50_median")
            cards.append({
                "title": b.get("label") or b.get("detector"),
                "badge": "AI 4类分割" if is_ai else "经典 CV",
                "badge_tone": "accent" if is_ai else "info",
                "meta": f"{_fmt_num(sess)} 场（有效 {_fmt_num(b.get('effective_runs', 0))}）",
                "metrics": [
                    {"label": "有效成功率", "value": _fmt_pct(b.get("effective_success_rate")), "highlight": True},
                    {"label": "场均砍树", "value": f"{b['avg_trees']} 棵" if b.get("avg_trees") is not None else "—"},
                    {"label": "感知延迟 p50", "value": f"{obs}ms" if obs is not None else "—"},
                ],
                "footnotes": [
                    f"丢线/无起点占比 {_fmt_pct(lost_rate)}",
                    f"均步数 {b.get('avg_steps') or '—'}",
                    f"效率 {str(b['trees_per_hour']) + ' 棵/h' if b.get('trees_per_hour') else '—'}",
                    f"累计砍树 {_fmt_num(b.get('total_trees', 0))}",
                ],
            })
        widgets.append({
            "type": "comparison_cards",
            "title": "自动砍树白线识别 · CV vs AI A/B 对照",
            "subtitle": "对比经典视觉 (cv) 与 4 类 AI 分割 (ai) 的完播率、砍树量、丢线率与单帧延迟",
            "columns": 2,
            "cards": cards,
        })

        keys: list[str] = []
        for b in ab:
            for k in (b.get("stop_reasons") or {}).keys():
                if k not in keys:
                    keys.append(k)
        keys = keys[:8]
        if keys:
            widgets.append({
                "type": "chart",
                "chart_type": "grouped_bar",
                "title": "停止原因对比（CV vs AI）",
                "subtitle": "重点观察走完终点与丢失白线比例变化",
                "x": [_label(catalog, "stop_reasons", k) for k in keys],
                "series": [
                    {
                        "name": b.get("label") or b.get("detector"),
                        "data": [int((b.get("stop_reasons") or {}).get(k) or 0) for k in keys],
                    }
                    for b in ab
                ],
            })

    rows = []
    for bk in backends:
        rows.append({
            "name": f"后端 · {bk.get('backend')}",
            "sessions": bk.get("sessions", 0),
            "rate": _fmt_pct(bk.get("effective_success_rate")),
            "avg_trees": bk.get("avg_trees") if bk.get("avg_trees") is not None else "—",
            "obs": f"{bk['observe_ms_p50_median']}ms" if bk.get("observe_ms_p50_median") is not None else "—",
        })
    for st in styles:
        rows.append({
            "name": f"路线 · {st.get('label')}",
            "sessions": st.get("sessions", 0),
            "rate": _fmt_pct(st.get("effective_success_rate")),
            "avg_trees": st.get("avg_trees") if st.get("avg_trees") is not None else "—",
            "obs": f"{st['observe_ms_p50_median']}ms" if st.get("observe_ms_p50_median") is not None else "—",
        })
    if rows:
        widgets.append({
            "type": "table",
            "title": "推理后端与路线方案明细",
            "subtitle": "识别 DML / CPU / 回退 CV 的性能差异",
            "columns": [
                {"key": "name", "label": "后端 / 路线方案", "align": "left"},
                {"key": "sessions", "label": "场次", "align": "right"},
                {"key": "rate", "label": "有效成功率", "align": "right"},
                {"key": "avg_trees", "label": "场均砍树", "align": "right"},
                {"key": "obs", "label": "感知 p50", "align": "right"},
            ],
            "rows": rows,
        })

    return {
        "id": "tree_chopping",
        "title": "砍树白线 A/B",
        "subtitle": "经典 CV 与 4 类 AI 分割对照及后端延迟",
        "badge": "L2",
        "min_rank": 2,
        "widgets": widgets,
    }


def _build_subsystems_panel(
    navigation: list[dict[str, Any]],
    assist: dict[str, Any],
    rhythm: dict[str, Any],
    recipe: dict[str, Any],
    recovery: dict[str, Any],
) -> dict[str, Any] | None:
    widgets: list[dict[str, Any]] = []
    kpis = []
    if rhythm.get("sessions"):
        kpis.append({
            "label": "音游辅助场次",
            "value": _fmt_num(rhythm["sessions"]),
            "hint": f"完成率 {_fmt_pct(rhythm.get('completion_rate'))} · 均值 {rhythm.get('avg_notes') or '—'} 音符",
        })
    if assist.get("sessions"):
        kpis.append({
            "label": "常驻辅助场次",
            "value": _fmt_num(assist["sessions"]),
            "hint": f"累计挂机 {round(float(assist.get('total_duration_s') or 0) / 3600.0, 1)}h",
        })
    if recipe.get("runs"):
        kpis.append({
            "label": "菜谱探索运行",
            "value": _fmt_num(recipe["runs"]),
            "hint": f"新解锁 {recipe.get('new_unlocked', 0)} · 复用图鉴 {recipe.get('reused_catalog', 0)}",
        })
    if recovery.get("runs"):
        kpis.append({
            "label": "拜访回家自动复位",
            "value": _fmt_pct(recovery.get("success_rate")),
            "hint": f"成功 {recovery.get('succeeded', 0)} / {recovery.get('runs', 0)}",
        })
    if kpis:
        widgets.append({"type": "kpi_row", "items": kpis})

    if navigation:
        widgets.append({
            "type": "table",
            "title": "3D 自动寻路与导航",
            "subtitle": "按目标模式拆解到达率与耗时中位数",
            "columns": [
                {"key": "label", "label": "寻路目标", "align": "left"},
                {"key": "total", "label": "总次数", "align": "right"},
                {"key": "reach_rate", "label": "到达率", "align": "right"},
                {"key": "dur", "label": "耗时 p50", "align": "right"},
            ],
            "rows": [
                {
                    "label": n.get("label") or n.get("mode"),
                    "total": n.get("total", 0),
                    "reach_rate": _fmt_pct(n.get("reach_rate")),
                    "dur": f"{n['duration_p50_s']}s" if n.get("duration_p50_s") is not None else "—",
                }
                for n in navigation
            ],
        })

    enabled = assist.get("enabled_modules") or []
    if enabled:
        widgets.append({
            "type": "bar_list",
            "title": "常驻辅助子模块启用率",
            "subtitle": f"统计基于 {assist.get('sessions', 0)} 场常驻辅助会话",
            "value_suffix": "%",
            "max_value": 100,
            "items": [
                {"label": m.get("label") or m.get("id"), "value": round(float(m.get("rate") or 0) * 100, 1)}
                for m in enabled[:10]
            ],
        })

    triggers = assist.get("triggers") or []
    if triggers:
        widgets.append({
            "type": "bar_list",
            "title": "常驻辅助累计触发次数",
            "subtitle": "按累计自动触发频次排序",
            "items": [
                {"label": t.get("label") or t.get("id"), "value": int(t.get("count") or 0)}
                for t in triggers[:10]
            ],
        })

    if not widgets:
        return None
    return {
        "id": "subsystems",
        "title": "寻路与常驻辅助",
        "subtitle": "3D 导航、常驻辅助、音游、菜谱探索与自动复位",
        "badge": "L1",
        "min_rank": 1,
        "widgets": widgets,
    }


def build_dynamic_panels(dashboard: dict[str, Any], catalog: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    cat = catalog if catalog is not None else load_base_catalog()
    panels: list[dict[str, Any]] = []

    p_fish = _build_fishing_panel(dashboard.get("fishing") or {}, cat)
    if p_fish:
        panels.append(p_fish)

    p_tree = _build_tree_panel(dashboard.get("tree_chopping") or {}, cat)
    if p_tree:
        panels.append(p_tree)

    p_sub = _build_subsystems_panel(
        dashboard.get("navigation") or [],
        dashboard.get("assist") or {},
        dashboard.get("rhythm") or {},
        dashboard.get("recipe_explore") or {},
        dashboard.get("auto_recovery") or {},
    )
    if p_sub:
        panels.append(p_sub)

    return panels
