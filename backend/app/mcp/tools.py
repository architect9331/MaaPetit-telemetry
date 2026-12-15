"""Native v3 MCP Tool definitions (zero legacy compatibility).

Designed specifically for AI coding & vision agents:
- 4 unified telemetry, diagnostics, and platform access tools (L1+/L2+)
- 8 first-class L3+ dataset curation, promotion, and AI labeling tools with human-in-the-loop guardrails
"""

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


TOOL_DEFS: list[dict[str, Any]] = [
    # ---- Platform & RBAC ----
    {
        "name": "platform_whoami",
        "min_rank": 1,
        "required_scope": "telemetry:read",
        "description": "Show your authenticated GitHub identity, live RBAC tier (L1/L2/L3/Owner), token scopes, dataset scope, and recent access upgrade requests.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "platform_request_access",
        "min_rank": 1,
        "max_rank": 2,
        "required_scope": "telemetry:read",
        "description": "Submit a self-service upgrade request to 'core' (L2) or 'maintainer' (L3, required for dataset curation & AI labeling). Requires Owner approval.",
        "inputSchema": {
            "type": "object",
            "required": ["requested_tier", "reason"],
            "properties": {
                "requested_tier": {"type": "string", "enum": ["core", "maintainer"]},
                "reason": {"type": "string"},
            },
        },
    },
    # ---- Telemetry & Diagnostics ----
    {
        "name": "telemetry_query",
        "min_rank": 1,
        "required_scope": "telemetry:read",
        "description": (
            "Query official-release MaaPetit telemetry. "
            "L1+ views: 'overview', 'features', 'env'. "
            "L2+ views: 'action_detail' (requires action), 'panel' (requires panel_id), 'release_diff', 'failures'."
        ),
        "inputSchema": {
            "type": "object",
            "required": ["view"],
            "properties": {
                "view": {
                    "type": "string",
                    "enum": ["overview", "features", "env", "action_detail", "panel", "release_diff", "failures"],
                },
                "days": {"type": "integer", "description": "Lookback window in days (1-30)."},
                "version": {"type": "string", "description": "Optional exact official release filter."},
                "category": {"type": "string", "description": "Optional category filter for 'features'."},
                "action": {"type": "string", "description": "Action ID for 'action_detail' or 'failures'."},
                "panel_id": {"type": "string", "enum": ["fishing", "tree_chopping", "subsystems"]},
                "base_version": {"type": "string", "description": "Baseline version for 'release_diff'."},
                "target_version": {"type": "string", "description": "Target version for 'release_diff'."},
                "outcome": {"type": "string", "enum": ["exception", "failed", "all"]},
                "limit": {"type": "integer"},
            },
        },
    },
    {
        "name": "diagnostics_inspect",
        "min_rank": 2,
        "required_scope": "diagnostics:read",
        "description": (
            "Inspect privacy-sanitized diagnostics. "
            "L2+ sources: 'errors', 'error_detail' (issue_id), 'logs', 'feedback_stats', 'feedback_list', 'feedback_detail' (ticket_id). "
            "L3+ sources: 'bundles', 'bundle_detail' (bundle_name)."
        ),
        "inputSchema": {
            "type": "object",
            "required": ["source"],
            "properties": {
                "source": {
                    "type": "string",
                    "enum": [
                        "errors",
                        "error_detail",
                        "logs",
                        "feedback_stats",
                        "feedback_list",
                        "feedback_detail",
                        "bundles",
                        "bundle_detail",
                    ],
                },
                "status": {"type": "string"},
                "issue_id": {"type": "string"},
                "q": {"type": "string"},
                "level": {"type": "string", "enum": ["", "fatal", "error", "warn", "warning", "info", "debug"]},
                "trace_id": {"type": "string"},
                "hours": {"type": "integer"},
                "ticket_id": {"type": "string"},
                "category": {"type": "string"},
                "module": {"type": "string"},
                "bundle_name": {"type": "string"},
                "limit": {"type": "integer"},
            },
        },
    },
    # ---- L3+ Datasets & Curation / AI Labeling ----
    {
        "name": "dataset_overview",
        "min_rank": 3,
        "required_scope": "dataset:read",
        "description": "List datasets (or inspect one dataset_id) with task_type, class schema, per-status/split item counts, and latest release metadata (L3+).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "dataset_id": {"type": "string", "description": "Optional dataset ID to inspect in detail."},
            },
        },
    },
    {
        "name": "dataset_export_url",
        "min_rank": 3,
        "required_scope": "dataset:read",
        "description": "Generate an audited 10-minute signed download URL and curl command for a ready dataset release ZIP (L3+).",
        "inputSchema": {
            "type": "object",
            "required": ["dataset_id"],
            "properties": {
                "dataset_id": {"type": "string"},
                "version_tag": {"type": "string", "description": "Optional specific release tag; defaults to latest ready release."},
            },
        },
    },
    {
        "name": "curation_next_batch",
        "min_rank": 3,
        "required_scope": "dataset:read",
        "description": "Fetch a batch of UID-masked raw samples for cleaning/triage with 10-minute signed image URLs, pHash metadata, and optional near-duplicate hints (L3+). Quarantined samples are always excluded.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "triage_status": {"type": "string", "enum": ["pending", "keep", "discard", ""], "description": "Default 'pending'. Quarantined samples are always excluded."},
                "scene": {"type": "string"},
                "lighting": {"type": "string"},
                "limit": {"type": "integer", "description": "Max items (1-36, default 12)."},
                "include_duplicates": {"type": "boolean", "description": "Include exact SHA-256 and pHash near-duplicate cluster hints."},
            },
        },
    },
    {
        "name": "curation_triage",
        "min_rank": 3,
        "required_scope": "curation:write",
        "description": "Submit single or batch AI triage decisions ('keep', 'discard', 'quarantine') for raw samples. AI agents cannot overwrite human triage decisions, and only the Owner can restore quarantined samples. Requires 'curation:write' token scope (L3+).",
        "inputSchema": {
            "type": "object",
            "required": ["items"],
            "properties": {
                "items": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 50,
                    "items": {
                        "type": "object",
                        "required": ["sample_token", "status"],
                        "properties": {
                            "sample_token": {"type": "string"},
                            "status": {"type": "string", "enum": ["keep", "discard", "quarantine"]},
                            "note": {"type": "string"},
                            "confidence": {"type": "number"},
                        },
                    },
                },
            },
        },
    },
    {
        "name": "dataset_promote_samples",
        "min_rank": 3,
        "required_scope": "curation:write",
        "description": "Promote curated 'keep' raw samples into a target dataset and split ('train', 'val', 'test', 'val_corners'). Requires 'curation:write' token scope (L3+).",
        "inputSchema": {
            "type": "object",
            "required": ["dataset_id", "sample_tokens"],
            "properties": {
                "dataset_id": {"type": "string"},
                "sample_tokens": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 100},
                "split": {"type": "string", "enum": ["train", "val", "test", "val_corners"], "description": "Default 'train'."},
            },
        },
    },
    {
        "name": "labeling_next_batch",
        "min_rank": 3,
        "required_scope": "dataset:read",
        "description": "Fetch dataset items needing labeling with dataset task_type, class schema, 10-minute signed image/mask URLs, existing labels, and lock state (L3+).",
        "inputSchema": {
            "type": "object",
            "required": ["dataset_id"],
            "properties": {
                "dataset_id": {"type": "string"},
                "status": {"type": "string", "description": "Default 'pending'."},
                "split": {"type": "string"},
                "limit": {"type": "integer", "description": "Max items (1-30, default 10)."},
            },
        },
    },
    {
        "name": "labeling_lock",
        "min_rank": 3,
        "required_scope": "labeling:write",
        "description": "Acquire ('claim') or release ('release') exclusive lease locks on dataset items before/after AI labeling. Requires 'labeling:write' token scope (L3+).",
        "inputSchema": {
            "type": "object",
            "required": ["action", "item_ids"],
            "properties": {
                "action": {"type": "string", "enum": ["claim", "release"]},
                "item_ids": {"type": "array", "items": {"type": "integer"}, "minItems": 1, "maxItems": 30},
            },
        },
    },
    {
        "name": "labeling_submit",
        "min_rank": 3,
        "required_scope": "labeling:write",
        "description": (
            "Submit single or batch AI annotations (YOLO boxes or segmentation polygons, auto-rasterizing PNG masks). "
            "Prerequisite: claim each item with `labeling_lock` (action='claim') using the same MCP token first; "
            "unlocked items are rejected with `lock_required`. Pass `base_version` from `labeling_next_batch` to get "
            "409 `version_conflict` detection instead of blind overwrite. "
            "Guardrail: always sets item status to 'in_review' or 'ai_draft'—NEVER 'approved'. Requires 'labeling:write' scope (L3+)."
        ),
        "inputSchema": {
            "type": "object",
            "required": ["submissions"],
            "properties": {
                "submissions": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 30,
                    "items": {
                        "type": "object",
                        "required": ["item_id"],
                        "properties": {
                            "item_id": {"type": "integer"},
                            "base_version": {
                                "type": "integer",
                                "description": "Expected annotation_version of the item (from labeling_next_batch) for optimistic concurrency; mismatch returns version_conflict.",
                            },
                            "boxes": {"type": "array", "items": {"type": "object"}},
                            "polygons": {"type": "array", "items": {"type": "object"}},
                            "model_hint": {"type": "string"},
                            "confidence": {"type": "number"},
                            "note": {"type": "string"},
                            "as_draft": {"type": "boolean"},
                            "keep_lock": {
                                "type": "boolean",
                                "description": "Keep the item lock after submitting; only honored together with as_draft=true (useful for multi-pass edits).",
                            },
                        },
                    },
                },
            },
        },
    },
]

TOOL_BY_NAME: dict[str, dict[str, Any]] = {t["name"]: t for t in TOOL_DEFS}
