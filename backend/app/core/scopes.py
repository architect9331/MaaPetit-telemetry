"""MCP scope definitions and scope normalization shared by services, API and MCP."""

from __future__ import annotations

from typing import Any

MCP_SCOPES: list[dict[str, Any]] = [
    {
        "id": "telemetry:read",
        "label": "遥测查询",
        "min_rank": 1,
        "is_write": False,
        "description": "查询线上遥测总览、功能表现、环境画像、版本对比与账号权限信息",
    },
    {
        "id": "diagnostics:read",
        "label": "诊断与反馈",
        "min_rank": 2,
        "is_write": False,
        "description": "查看 GlitchTip 异常堆栈、结构化日志、玩家反馈（L3+ 含诊断包）",
    },
    {
        "id": "dataset:read",
        "label": "数据集与样本只读",
        "min_rank": 3,
        "is_write": False,
        "description": "读取采样原图、重复聚类、数据集统计及生成有时效的数据集导出链接",
    },
    {
        "id": "curation:write",
        "label": "AI 清洗与入库",
        "min_rank": 3,
        "is_write": True,
        "description": "提交原始样本清洗建议（保留/丢弃/隔离）并将筛选后样本晋升入库",
    },
    {
        "id": "labeling:write",
        "label": "AI 预标注与锁图",
        "min_rank": 3,
        "is_write": True,
        "description": "认领/释放标注锁，提交 AI 预标注框或分割轮廓（仅进入待审核，受人工护栏保护）",
    },
]
MCP_SCOPE_BY_ID: dict[str, dict[str, Any]] = {s["id"]: s for s in MCP_SCOPES}
LEGACY_READ_ALIAS = "read"
LEGACY_WRITE_ALIAS = "annotate"


def expand_effective_scopes(raw_scopes: list[str] | set[str], rank: int) -> set[str]:
    """Expand granular and legacy ('read'/'annotate') scopes bounded by live tier rank."""
    raw = {str(s).strip() for s in (raw_scopes or []) if str(s).strip()}
    eff: set[str] = set()
    for spec in MCP_SCOPES:
        if rank < int(spec["min_rank"]):
            continue
        sid = spec["id"]
        if sid in raw:
            eff.add(sid)
        elif not spec["is_write"] and LEGACY_READ_ALIAS in raw:
            eff.add(sid)
        elif spec["is_write"] and LEGACY_WRITE_ALIAS in raw:
            eff.add(sid)
    return eff


def normalize_requested_scopes(
    requested: list[str] | None,
    *,
    rank: int,
    allow_annotate: bool = False,
) -> list[str]:
    """Normalize explicit or legacy scope selections into canonical scopes allowed for `rank`."""
    if requested is None:
        raw: list[str] = [LEGACY_READ_ALIAS]
        if allow_annotate and rank >= 3:
            raw.append(LEGACY_WRITE_ALIAS)
        eff = expand_effective_scopes(raw, rank)
    else:
        eff = expand_effective_scopes(requested, rank)
    return [s["id"] for s in MCP_SCOPES if s["id"] in eff]
