"""Native v3 Streamable HTTP MCP JSON-RPC 2.0 dispatcher."""

from __future__ import annotations

import json
import logging
import time
from typing import Any
import uuid

import httpx
from sqlalchemy import desc, func, select
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from app.core.config import Settings
from app.db.base import utcnow
from app.db.models import Dataset, DatasetItem, DatasetRelease, McpToken
from app.core.scopes import expand_effective_scopes
from app.mcp.tools import MCP_SCOPE_BY_ID, TOOL_BY_NAME, TOOL_DEFS
from app.services.auth_service import (
    create_access_request,
    get_mcp_policy,
    issue_download_sig,
    list_access_requests,
    record_audit,
)
from app.services.bundles_service import BundlesService
from app.services.dataset.datasets import list_datasets
from app.services.dataset.items import query_dataset_items
from app.services.dataset.leases import claim_dataset_item, release_dataset_item
from app.services.dataset.mutations import submit_annotation
from app.services.dataset_curation import (
    find_sample_duplicates,
    promote_samples_to_dataset,
    query_samples,
    triage_sample,
)
from app.services.feedback_service import FeedbackService
from app.services.glitchtip_service import GlitchTipService
from app.services.telemetry_service import (
    filter_dashboard_for_tier,
    get_dashboard,
    get_recent_failures,
    get_release_diff,
)

PROTOCOL_VERSION = "2025-03-26"
SERVER_INFO = {"name": "maapetit-telemetry-v3", "version": "3.0.0"}

logger = logging.getLogger(__name__)


def _rpc_result(req_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _rpc_error(req_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def _tool_text(payload: Any, is_error: bool = False) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False, indent=2)}],
        "isError": is_error,
    }


def _coerce_int(value: Any) -> tuple[int | None, bool]:
    """Strictly parse an int-like value (reject bools, floats with fractions, junk strings)."""
    if isinstance(value, bool):
        return None, False
    if isinstance(value, int):
        return value, True
    if isinstance(value, float):
        return (int(value), True) if value.is_integer() else (None, False)
    if isinstance(value, str):
        s = value.strip()
        if s and (s.isdigit() or (s[0] in "+-" and s[1:].isdigit())):
            return int(s), True
    return None, False


class _BadArgs(ValueError):
    """Raised when a tool argument fails validation (surfaced as a tool error)."""


def _int_arg(args: dict[str, Any], key: str, default: int, *, minimum: int = 1, maximum: int | None = None) -> int:
    """Read an integer argument, rejecting non-numeric junk instead of raising TypeError."""
    raw = args.get(key)
    if raw is None or raw == "":
        return default
    value, ok = _coerce_int(raw)
    if not ok or value is None:
        raise _BadArgs(f"argument '{key}' must be an integer")
    if value < minimum:
        raise _BadArgs(f"argument '{key}' must be >= {minimum}")
    if maximum is not None and value > maximum:
        value = maximum
    return value


async def _exec_telemetry_query(
    db: AsyncSession,
    rank: int,
    args: dict[str, Any],
) -> tuple[bool, Any]:
    view = str(args.get("view") or "").strip()
    days = _int_arg(args, "days", 14 if view == "release_diff" else 7, minimum=1, maximum=30)
    ver = str(args.get("version") or "").strip()

    if view in ("action_detail", "panel", "release_diff", "failures") and rank < 2:
        return False, {"error": "insufficient_tier", "required_rank": 2, "view": view}

    if view == "overview":
        d = filter_dashboard_for_tier(await get_dashboard(db, days=days, version=ver), rank)
        return True, {
            "overview": d["overview"],
            "health_alerts": d["health_alerts"],
            "versions": d["versions"][:12],
            "daily_trend": d["daily_trend"],
        }

    if view == "features":
        cat = str(args.get("category") or "").strip()
        d = filter_dashboard_for_tier(await get_dashboard(db, days=days, version=ver), rank)
        feats = [f for f in d["features"] if not cat or f.get("category") == cat]
        return True, {
            "overview": {"days": d["overview"]["days"], "version_filter": ver},
            "features": feats,
            "version_matrix": d["version_matrix"],
        }

    if view == "env":
        d = await get_dashboard(db, days=days, version=ver)
        return True, {"days": d["overview"]["days"], "version_filter": ver, "env": d["env"]}

    if view == "action_detail":
        action = str(args.get("action") or "").strip()
        d = await get_dashboard(db, days=days, version=ver)
        feat = next((f for f in d["features"] if f["action"] == action), None)
        detail = (d.get("action_details") or {}).get(action)
        if not feat and not detail:
            return False, {"error": "action_not_found", "available_actions": [f["action"] for f in d["features"]]}
        return True, {"action": action, "summary": feat, "introspected_metrics": detail}

    if view == "panel":
        pid = str(args.get("panel_id") or "").strip()
        d = filter_dashboard_for_tier(await get_dashboard(db, days=days, version=ver), rank)
        panel = next((p for p in (d.get("panels") or []) if p.get("id") == pid), None)
        if not panel:
            return False, {"error": "panel_not_found", "available_panels": [p["id"] for p in (d.get("panels") or [])]}
        return True, panel

    if view == "release_diff":
        return True, await get_release_diff(
            db,
            days=days,
            base_version=str(args.get("base_version") or "").strip(),
            target_version=str(args.get("target_version") or "").strip(),
        )

    if view == "failures":
        return True, await get_recent_failures(
            db,
            days=days,
            version=ver,
            action=str(args.get("action") or "").strip(),
            outcome=str(args.get("outcome") or "exception").strip(),
            limit=_int_arg(args, "limit", 40, minimum=1, maximum=100),
        )

    return False, {"error": f"unknown_view:{view}"}


async def _exec_diagnostics_inspect(
    settings: Settings,
    user: dict[str, Any],
    args: dict[str, Any],
    http_client: httpx.AsyncClient | None,
) -> tuple[bool, Any]:
    rank = int(user["tier_rank"])
    login = str(user["login"])
    tok_id = str(user.get("token_id") or "")
    origin = settings.normalized_origin
    src = str(args.get("source") or "").strip()

    if src in ("bundles", "bundle_detail") and rank < 3:
        return False, {"error": "insufficient_tier", "required_rank": 3, "source": src}

    if src == "errors":
        gt = GlitchTipService(settings, http_client=http_client)
        return True, await gt.get_issues(
            status=str(args.get("status") or "unresolved").strip(),
            limit=_int_arg(args, "limit", 30, minimum=1, maximum=100),
        )

    if src == "error_detail":
        gt = GlitchTipService(settings, http_client=http_client)
        code, payload = await gt.get_issue_detail(str(args.get("issue_id") or ""), tier_rank=rank)
        return code == 200, payload

    if src == "logs":
        gt = GlitchTipService(settings, http_client=http_client)
        code, payload = await gt.search_logs(
            query=str(args.get("q") or ""),
            level=str(args.get("level") or ""),
            trace_id=str(args.get("trace_id") or ""),
            hours=_int_arg(args, "hours", 24, minimum=1, maximum=168),
            limit=_int_arg(args, "limit", 20, minimum=1, maximum=50),
        )
        return code == 200, payload

    if src == "feedback_stats":
        fb = FeedbackService(settings, http_client=http_client)
        code, payload = await fb.get_stats()
        return code == 200, payload

    if src == "feedback_list":
        fb = FeedbackService(settings, http_client=http_client)
        code, payload = await fb.list_feedbacks(
            status=str(args.get("status") or "pending"),
            category=str(args.get("category") or ""),
            module=str(args.get("module") or ""),
            q=str(args.get("q") or ""),
            limit=_int_arg(args, "limit", 25, minimum=1, maximum=50),
            tier_rank=min(rank, 2),
        )
        return code == 200, payload

    if src == "feedback_detail":
        fb = FeedbackService(settings, http_client=http_client)
        code, payload = await fb.get_feedback(str(args.get("ticket_id") or ""), tier_rank=min(rank, 2))
        return code == 200, payload

    if src == "bundles":
        bundles = BundlesService(settings.bundles_dir)
        return True, await bundles.alist_recent(limit=_int_arg(args, "limit", 20, minimum=1, maximum=50))

    if src == "bundle_detail":
        bundles = BundlesService(settings.bundles_dir)
        bname = str(args.get("bundle_name") or "").strip()
        code, payload = await bundles.ainspect_bundle(bname)
        if code == 200 and isinstance(payload.get("bundle"), dict):
            sig = issue_download_sig(settings, kind="bundle", target=bname, login=login, token_id=tok_id)
            payload["bundle"]["signed_download_url"] = f"{origin}/api/mcp/download?sig={sig}"
            for entry in payload["bundle"].get("entries") or []:
                if entry.get("kind") == "image":
                    esig = issue_download_sig(settings, kind="bundle_entry", target=bname, login=login, entry=entry["path"], token_id=tok_id)
                    entry["signed_url"] = f"{origin}/api/mcp/download?sig={esig}"
        return code == 200, payload

    return False, {"error": f"unknown_source:{src}"}


async def _execute_tool(
    *,
    db: AsyncSession,
    settings: Settings,
    user: dict[str, Any],
    name: str,
    args: dict[str, Any],
    http_client: httpx.AsyncClient | None = None,
    eff_scopes: set[str] | None = None,
    policy: dict[str, Any] | None = None,
) -> tuple[bool, Any]:
    rank = int(user["tier_rank"])
    login = str(user["login"])
    tok_id = str(user.get("token_id") or "")
    origin = settings.normalized_origin
    allowed_datasets = {str(d).strip() for d in (user.get("allowed_datasets") or []) if str(d).strip()}

    if name == "platform_whoami":
        my_reqs = (await list_access_requests(db, login=login))[:5]
        return True, {
            "login": login,
            "tier": user["tier"],
            "tier_code": user["tier_code"],
            "tier_label": user["tier_label"],
            "tier_rank": rank,
            "token_id": str(user.get("token_id") or ""),
            "token_scopes": sorted(eff_scopes or expand_effective_scopes(user.get("token_scopes") or [], rank)),
            "allowed_datasets": sorted(allowed_datasets),
            "global_write_enabled": bool((policy or {}).get("global_write_enabled", True)),
            "permissions": user["permissions"],
            "recent_access_requests": my_reqs,
        }

    if name == "platform_request_access":
        ok, msg, rec = await create_access_request(
            db,
            login=login,
            current_tier=str(user["tier"]),
            requested_tier=str(args.get("requested_tier") or ""),
            reason=str(args.get("reason") or ""),
        )
        return ok, ({"ok": True, "status_msg": msg, "request": rec} if ok else {"ok": False, "error": msg})

    if name == "telemetry_query":
        return await _exec_telemetry_query(db, rank, args)

    if name == "diagnostics_inspect":
        return await _exec_diagnostics_inspect(settings, user, args, http_client)

    if name == "dataset_overview":
        ds_id = str(args.get("dataset_id") or "").strip()
        if allowed_datasets and ds_id and ds_id not in allowed_datasets:
            return False, {"error": "dataset_not_allowed", "dataset_id": ds_id}
        ds_list = await list_datasets(db)
        if allowed_datasets:
            ds_list = [d for d in ds_list if d["id"] in allowed_datasets]
        if ds_id:
            ds_list = [d for d in ds_list if d["id"] == ds_id]
            if not ds_list:
                return False, {"error": "dataset_not_found"}
        stmt = select(DatasetItem.dataset_id, DatasetItem.split, DatasetItem.status, func.count(DatasetItem.id)).group_by(
            DatasetItem.dataset_id, DatasetItem.split, DatasetItem.status
        )
        if ds_id:
            stmt = stmt.where(DatasetItem.dataset_id == ds_id)
        elif allowed_datasets:
            stmt = stmt.where(DatasetItem.dataset_id.in_(allowed_datasets))
        rows = (await db.execute(stmt)).all()
        split_status: dict[str, dict[str, dict[str, int]]] = {}
        for d_id, sp, st, cnt in rows:
            sp_map = split_status.setdefault(d_id, {}).setdefault(sp, {})
            sp_map[st] = int(cnt)
        for d in ds_list:
            d["split_status_matrix"] = split_status.get(d["id"], {})
        return True, {"ok": True, "datasets": ds_list}

    if name == "dataset_export_url":
        ds_id = str(args.get("dataset_id") or "").strip()
        if allowed_datasets and ds_id not in allowed_datasets:
            return False, {"error": "dataset_not_allowed", "dataset_id": ds_id}
        vtag = str(args.get("version_tag") or "").strip()
        stmt = select(DatasetRelease).where(DatasetRelease.dataset_id == ds_id, DatasetRelease.status == "ready")
        if vtag:
            stmt = stmt.where(DatasetRelease.version_tag == vtag)
        rel = (await db.execute(stmt.order_by(desc(DatasetRelease.id)).limit(1))).scalar_one_or_none()
        if rel is None:
            return False, {"error": "dataset_release_not_found"}
        sig = issue_download_sig(settings, kind="dataset_release", target=ds_id, login=login, entry=rel.version_tag, token_id=tok_id)
        url = f"{origin}/api/mcp/download?sig={sig}"
        return True, {
            "dataset_id": ds_id,
            "version_tag": rel.version_tag,
            "filename": rel.zip_filename,
            "size_bytes": rel.zip_size_bytes,
            "sha256": rel.zip_sha256,
            "expires_in_seconds": 600,
            "download_url": url,
            "curl_command": f'curl -fSL "{url}" -o "{rel.zip_filename}"',
        }

    if name == "curation_next_batch":
        if "triage_status" not in args or args.get("triage_status") is None:
            triage_st = "pending"
        else:
            triage_st = str(args.get("triage_status") or "")
        if triage_st == "quarantine":
            return False, {"error": "quarantine_excluded"}
        res = await query_samples(
            db,
            scene=str(args.get("scene") or ""),
            lighting=str(args.get("lighting") or ""),
            triage_status=triage_st,
            exclude_quarantine=True,
            limit=_int_arg(args, "limit", 12, minimum=1, maximum=36),
        )
        for it in res.get("items") or []:
            sig = issue_download_sig(settings, kind="sample", target=it["id"], login=login, token_id=tok_id)
            it["signed_url"] = f"{origin}/api/mcp/download?sig={sig}"
        if args.get("include_duplicates"):
            res["duplicates"] = await find_sample_duplicates(db, max_hamming=4, limit=20)
        return True, res

    if name == "curation_triage":
        raw_items = args.get("items")
        if not isinstance(raw_items, list) or not raw_items:
            return False, {"error": "items_required"}
        results: list[dict[str, Any]] = []
        ok_cnt = 0
        for entry in raw_items[:50]:
            if not isinstance(entry, dict):
                continue
            tok = str(entry.get("sample_token") or "").strip()
            code, payload = await triage_sample(
                db,
                token=tok,
                status=str(entry.get("status") or ""),
                actor=login,
                actor_tier=str(user["tier"]),
                source="ai_mcp",
                note=str(entry.get("note") or ""),
                confidence=entry.get("confidence"),
            )
            if code == 200:
                ok_cnt += 1
                results.append({"sample_token": tok, "ok": True, "sample": payload["sample"]})
            else:
                results.append({"sample_token": tok, "ok": False, "error": payload.get("error")})
        return ok_cnt > 0, {"ok": ok_cnt > 0, "updated": ok_cnt, "results": results}

    if name == "dataset_promote_samples":
        ds_id = str(args.get("dataset_id") or "").strip()
        if allowed_datasets and ds_id not in allowed_datasets:
            return False, {"error": "dataset_not_allowed", "dataset_id": ds_id}
        raw_tokens = args.get("sample_tokens")
        if raw_tokens is None:
            return False, {"error": "sample_tokens_required"}
        if not isinstance(raw_tokens, list) or not raw_tokens:
            return False, {"error": "invalid_sample_tokens"}
        if len(raw_tokens) > 100:
            return False, {"error": "invalid_sample_tokens", "max_items": 100}
        code, payload = await promote_samples_to_dataset(
            db,
            settings,
            dataset_id=ds_id,
            sample_tokens=list(raw_tokens),
            split=str(args.get("split") or "train").strip(),
            actor=login,
            actor_tier=str(user["tier"]),
            source="ai_mcp",
        )
        return code == 200, payload

    if name == "labeling_next_batch":
        ds_id = str(args.get("dataset_id") or "").strip()
        if allowed_datasets and ds_id not in allowed_datasets:
            return False, {"error": "dataset_not_allowed", "dataset_id": ds_id}
        st = str(args.get("status") if "status" in args else "pending")
        mcp_sid = f"mcp:{user.get('token_id') or login}"
        code, payload = await query_dataset_items(
            db,
            ds_id,
            split=str(args.get("split") or ""),
            status=st,
            limit=min(60, _int_arg(args, "limit", 10, minimum=1, maximum=30) * 2),
        )
        if code == 200:
            want_limit = _int_arg(args, "limit", 10, minimum=1, maximum=30)
            unlocked_items = [
                it
                for it in (payload.get("items") or [])
                if not it.get("lock_owner")
                or (it.get("lock_owner") == login and it.get("lock_session_id") in ("", mcp_sid))
            ][:want_limit]
            for it in unlocked_items:
                isig = issue_download_sig(settings, kind="dataset_item_image", target=it["image_token"], login=login, token_id=tok_id)
                it["signed_image_url"] = f"{origin}/api/mcp/download?sig={isig}"
                if it.get("mask_token"):
                    msig = issue_download_sig(settings, kind="dataset_item_mask", target=it["mask_token"], login=login, token_id=tok_id)
                    it["signed_mask_url"] = f"{origin}/api/mcp/download?sig={msig}"
            payload["items"] = unlocked_items
        return code == 200, payload

    if name == "labeling_lock":
        action = str(args.get("action") or "").strip()
        raw_ids = args.get("item_ids")
        if raw_ids is None:
            return False, {"error": "invalid_lock_request"}
        if not isinstance(raw_ids, list):
            return False, {"error": "invalid_lock_request"}
        item_ids: list[int] = []
        for raw_id in raw_ids[:30]:
            iid_val, iid_ok = _coerce_int(raw_id)
            if not iid_ok or iid_val is None or iid_val <= 0:
                return False, {"error": "invalid_item_id", "value": str(raw_id)[:32]}
            item_ids.append(iid_val)
        if action not in ("claim", "release") or not item_ids:
            return False, {"error": "invalid_lock_request"}
        item_meta: dict[int, tuple[str, str]] = {}
        rows = (
            await db.execute(
                select(DatasetItem.id, DatasetItem.dataset_id, DatasetItem.status).where(
                    DatasetItem.id.in_(sorted(set(item_ids)))
                )
            )
        ).all()
        item_meta = {int(rid): (str(did), str(st)) for rid, did, st in rows}
        mcp_sid = f"mcp:{user.get('token_id') or login}"
        results: list[dict[str, Any]] = []
        ok_cnt = 0
        for iid_int in item_ids:
            meta = item_meta.get(iid_int)
            ds_id = meta[0] if meta else None
            if allowed_datasets and ds_id not in allowed_datasets:
                results.append({"item_id": iid_int, "ok": False, "error": "dataset_not_allowed"})
                continue
            # Never acquire a lease on a human-approved / in-review item: AI
            # annotations cannot overwrite those, so a lock only blocks humans.
            if action == "claim" and meta is not None and meta[1] in ("approved", "in_review"):
                results.append({"item_id": iid_int, "ok": False, "error": "human_annotation_protected"})
                continue
            if action == "claim":
                code, payload = await claim_dataset_item(
                    db, settings, item_id=iid_int, actor=login, session_id=mcp_sid
                )
            else:
                code, payload = await release_dataset_item(
                    db, item_id=iid_int, actor=login, session_id=mcp_sid, force=False
                )
            if code == 200:
                ok_cnt += 1
                results.append({"item_id": iid_int, "ok": True, "item": payload["item"]})
            else:
                results.append({"item_id": iid_int, "ok": False, "error": payload.get("error")})
        return ok_cnt > 0, {"ok": ok_cnt > 0, "action": action, "succeeded": ok_cnt, "results": results}

    if name == "labeling_submit":
        subs = args.get("submissions")
        if not isinstance(subs, list) or not subs:
            return False, {"error": "submissions_required"}
        mcp_sid = f"mcp:{tok_id or login}"[:64]
        requested_ids: list[int] = []
        for entry in subs[:30]:
            if not isinstance(entry, dict):
                continue
            iid_val, iid_ok = _coerce_int(entry.get("item_id"))
            if iid_ok and iid_val is not None and iid_val > 0:
                requested_ids.append(iid_val)
        # Only preload lightweight `(id, dataset_id)` pairs for whitelist checks.
        # Do NOT preload ORM DatasetItem entities: with `expire_on_commit=False`
        # they would sit in the identity map and mask concurrent human approvals
        # / lock changes from the row-locked reads inside submit_annotation.
        item_dataset: dict[int, str] = {}
        if requested_ids:
            rows = (
                await db.execute(
                    select(DatasetItem.id, DatasetItem.dataset_id).where(
                        DatasetItem.id.in_(sorted(set(requested_ids)))
                    )
                )
            ).all()
            item_dataset = {int(rid): str(did) for rid, did in rows}
        results: list[dict[str, Any]] = []
        ok_cnt = 0
        for entry in subs[:30]:
            if not isinstance(entry, dict):
                continue
            iid_val, iid_ok = _coerce_int(entry.get("item_id"))
            if not iid_ok or iid_val is None or iid_val <= 0:
                results.append({"item_id": 0, "ok": False, "error": "invalid_item_id"})
                continue
            iid = iid_val
            ds_id = item_dataset.get(iid)
            if ds_id is None:
                results.append({"item_id": iid, "ok": False, "error": "item_not_found"})
                continue
            if allowed_datasets and ds_id not in allowed_datasets:
                results.append({"item_id": iid, "ok": False, "error": "dataset_not_allowed"})
                continue
            # submit_annotation is the single source of truth for fresh lock
            # state and the human-annotation guardrail (it row-locks and reloads).
            base_raw = entry.get("base_version")
            base_ver: int | None = None
            if base_raw is not None:
                base_ver, base_ok = _coerce_int(base_raw)
                if not base_ok or base_ver is None or base_ver < 0:
                    results.append({"item_id": iid, "ok": False, "error": "invalid_base_version"})
                    continue
            as_draft = bool(entry.get("as_draft", False))
            keep_lock = bool(entry.get("keep_lock", False))
            boxes_raw = entry.get("boxes")
            if boxes_raw is None:
                boxes_val: list[Any] = []
            elif isinstance(boxes_raw, list):
                boxes_val = boxes_raw
            else:
                results.append({"item_id": iid, "ok": False, "error": "invalid_boxes"})
                continue
            polygons_raw = entry.get("polygons")
            if polygons_raw is None:
                polygons_val: list[Any] = []
            elif isinstance(polygons_raw, list):
                polygons_val = polygons_raw
            else:
                results.append({"item_id": iid, "ok": False, "error": "invalid_polygons"})
                continue
            brush_raw = entry.get("brush_masks")
            if brush_raw is None:
                brush_val: list[Any] | None = None
            elif isinstance(brush_raw, list):
                brush_val = brush_raw
            else:
                results.append({"item_id": iid, "ok": False, "error": "invalid_brush_masks"})
                continue
            code, payload = await submit_annotation(
                db,
                settings,
                item_id=iid,
                actor=login,
                actor_tier=str(user["tier"]),
                source="ai_mcp",
                boxes=boxes_val,
                polygons=polygons_val,
                brush_masks=brush_val,
                model_hint=str(entry.get("model_hint") or "mcp-agent"),
                confidence=entry.get("confidence"),
                note=str(entry.get("note") or ""),
                as_draft=as_draft,
                auto_approve=False,  # Hard guardrail: AI submissions NEVER auto-approve
                base_version=base_ver,
                session_id=mcp_sid,
                keep_lock=keep_lock,
            )
            if code == 200:
                ok_cnt += 1
                results.append({
                    "item_id": iid,
                    "ok": True,
                    "version": payload["version"],
                    "item": payload["item"],
                })
            else:
                err_entry: dict[str, Any] = {"item_id": iid, "ok": False, "error": payload.get("error")}
                for key in ("server_version", "base_version", "lock_owner", "same_user_other_tab", "hint", "item"):
                    if key in payload:
                        err_entry[key] = payload[key]
                results.append(err_entry)
        return ok_cnt > 0, {"ok": ok_cnt > 0, "submitted": ok_cnt, "results": results}

    return False, {"error": f"unknown_tool:{name}"}


async def _audit_tool_denied(
    db: AsyncSession,
    user: dict[str, Any],
    tool_name: str,
    reason: str,
    extra: dict[str, Any] | None = None,
    *,
    session_factory: async_sessionmaker[AsyncSession] | None = None,
) -> None:
    """Best-effort audit entry for MCP tool rejections (never blocks the reply).

    Uses an independent session when possible so committing or failing the audit
    row can never commit / roll back the caller's request transaction.
    """
    audit_kwargs: dict[str, Any] = {
        "actor": str(user.get("login") or ""),
        "actor_tier": str(user.get("tier") or ""),
        "category": "mcp",
        "action": "tool_denied",
        "target": str(tool_name or "")[:64],
        "detail": {
            "reason": reason,
            "token_id": str(user.get("token_id") or ""),
            **(extra or {}),
        },
    }
    try:
        if session_factory is not None:
            async with session_factory() as audit_db:
                await record_audit(audit_db, commit=True, **audit_kwargs)
            return
        bind = getattr(db, "bind", None)
        if isinstance(bind, AsyncEngine):
            factory = async_sessionmaker(bind, class_=AsyncSession, expire_on_commit=False)
            async with factory() as audit_db:
                await record_audit(audit_db, commit=True, **audit_kwargs)
            return
        # Fallback without a session factory: isolate the insert in a savepoint,
        # then commit explicitly -- denial paths return immediately and get_db()
        # rolls back an uncommitted request transaction on close.
        try:
            async with db.begin_nested():
                await record_audit(db, commit=False, **audit_kwargs)
                await db.flush()
            await db.commit()
        except Exception:
            logger.exception("mcp rejection audit failed tool=%s", tool_name)
    except Exception:
        logger.exception("mcp rejection audit failed tool=%s", tool_name)


async def handle_mcp_jsonrpc(
    *,
    db: AsyncSession,
    settings: Settings,
    user: dict[str, Any],
    msg: dict[str, Any],
    http_client: httpx.AsyncClient | None = None,
    session_factory: async_sessionmaker[AsyncSession] | None = None,
) -> tuple[int, dict[str, Any] | None]:
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
        return 400, _rpc_error(None, -32600, "Invalid JSON-RPC 2.0 request")

    method = str(msg.get("method") or "")
    req_id = msg.get("id")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

    if req_id is None and method.startswith("notifications/"):
        return 202, None

    rank = int(user["tier_rank"])
    eff_scopes = expand_effective_scopes(user.get("token_scopes") or [], rank)
    policy = await get_mcp_policy(db)

    if method == "initialize":
        return 200, _rpc_result(
            req_id,
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": SERVER_INFO,
                "instructions": (
                    f"Authenticated as @{user['login']} ({user['tier_code']} · {user['tier_label']}), "
                    f"token scopes={sorted(eff_scopes)}, global_write_enabled={policy['global_write_enabled']}. "
                    "Native v3 MCP surface: use `telemetry_query` & `diagnostics_inspect` for telemetry/diagnostics, "
                    "and `curation_*` / `dataset_*` / `labeling_*` (L3+ with write scopes) for AI-assisted dataset cleaning & labeling. "
                    "All AI-submitted annotations enter 'in_review' or 'ai_draft' for human verification."
                ),
            },
        )

    if method == "ping":
        return 200, _rpc_result(req_id, {})

    if method == "tools/list":
        tools = []
        for t in TOOL_DEFS:
            if rank < int(t.get("min_rank", 1)):
                continue
            max_r = t.get("max_rank")
            if max_r is not None and rank > int(max_r):
                continue
            req_scope = str(t.get("required_scope") or "telemetry:read")
            if req_scope not in eff_scopes:
                continue
            if MCP_SCOPE_BY_ID.get(req_scope, {}).get("is_write") and not policy["global_write_enabled"]:
                continue
            tools.append({
                "name": t["name"],
                "description": t["description"],
                "inputSchema": t["inputSchema"],
            })
        return 200, _rpc_result(req_id, {"tools": tools})

    if method == "tools/call":
        name = str(params.get("name") or "").strip()
        args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        tdef = TOOL_BY_NAME.get(name)
        if not tdef:
            await _audit_tool_denied(db, user, name, "unknown_tool", session_factory=session_factory)
            return 200, _rpc_result(req_id, _tool_text({"error": f"unknown_tool:{name}"}, is_error=True))
        if rank < int(tdef.get("min_rank", 1)):
            await _audit_tool_denied(
                db, user, name, "insufficient_tier",
                {"required_rank": tdef["min_rank"], "your_rank": rank},
                session_factory=session_factory,
            )
            return 200, _rpc_result(
                req_id,
                _tool_text(
                    {
                        "error": "insufficient_tier",
                        "your_tier": user["tier_code"],
                        "required_rank": tdef["min_rank"],
                        "hint": "Call `platform_request_access` to request an upgrade from the Owner.",
                    },
                    is_error=True,
                ),
            )
        max_rank = tdef.get("max_rank")
        if max_rank is not None and rank > int(max_rank):
            await _audit_tool_denied(
                db, user, name, "tool_not_applicable_for_tier",
                {"max_rank": int(max_rank), "your_rank": rank},
                session_factory=session_factory,
            )
            return 200, _rpc_result(
                req_id,
                _tool_text(
                    {
                        "error": "tool_not_applicable_for_tier",
                        "your_tier": user["tier_code"],
                        "max_rank": int(max_rank),
                        "hint": "This tool is only meaningful for lower tiers; your tier already has that capability.",
                    },
                    is_error=True,
                ),
            )
        req_scope = str(tdef.get("required_scope") or "telemetry:read")
        if req_scope not in eff_scopes:
            await _audit_tool_denied(
                db, user, name, "insufficient_token_scope",
                {"required_scope": req_scope},
                session_factory=session_factory,
            )
            return 200, _rpc_result(
                req_id,
                _tool_text(
                    {
                        "error": "insufficient_token_scope",
                        "required_scope": req_scope,
                        "token_scopes": sorted(eff_scopes),
                    },
                    is_error=True,
                ),
            )
        if MCP_SCOPE_BY_ID.get(req_scope, {}).get("is_write") and not policy["global_write_enabled"]:
            await _audit_tool_denied(
                db, user, name, "global_mcp_write_disabled",
                {"required_scope": req_scope},
                session_factory=session_factory,
            )
            return 200, _rpc_result(
                req_id,
                _tool_text(
                    {
                        "error": "global_mcp_write_disabled",
                        "message": "Owner has temporarily paused all AI write tools (curation & labeling).",
                    },
                    is_error=True,
                ),
            )

        t0 = time.monotonic()
        try:
            ok, payload = await _execute_tool(
                db=db,
                settings=settings,
                user=user,
                name=name,
                args=args,
                http_client=http_client,
                eff_scopes=eff_scopes,
                policy=policy,
            )
        except _BadArgs as exc:
            # Invalid argument type/range is a client error, not a server fault:
            # answer with a proper JSON-RPC Invalid params error.
            return 200, _rpc_error(req_id, -32602, f"Invalid params: {exc}")
        except Exception as exc:
            # A failed statement leaves the session in an aborted transaction on
            # PostgreSQL; without this rollback every subsequent query on the same
            # session (the token stats + audit write below) raises PendingRollbackError.
            try:
                await db.rollback()
            except Exception:
                logger.exception("mcp tool=%s rollback failed", name)
            # Never leak SQL / driver / host details to the caller: log the full
            # exception server-side and return a generic, request-traceable error.
            err_id = uuid.uuid4().hex[:12]
            logger.exception("mcp tool=%s failed (ref=%s)", name, err_id)
            ok, payload = False, {
                "error": "internal_error",
                "message": "The tool failed on the server. Reference this id when reporting: "
                + err_id,
                "ref": err_id,
            }
        dur_ms = int((time.monotonic() - t0) * 1000)

        tok_id = str(user.get("token_id") or "")
        if tok_id:
            try:
                tok_row = await db.get(McpToken, tok_id)
                if tok_row is not None:
                    tok_row.call_count = int(tok_row.call_count or 0) + 1
                    tok_row.last_tool = name[:64]
                    tok_row.last_used_at = utcnow()
            except Exception:
                logger.exception("mcp tool=%s token stats update failed", name)
                await db.rollback()

        await record_audit(
            db,
            actor=str(user["login"]),
            actor_tier=str(user["tier"]),
            category="mcp",
            action="tool_call",
            target=name,
            detail={
                "ok": ok,
                "duration_ms": dur_ms,
                "token_id": tok_id,
                "args_keys": sorted(args.keys()),
            },
            commit=True,
        )
        return 200, _rpc_result(req_id, _tool_text(payload, is_error=not ok))

    return 200, _rpc_error(req_id, -32601, f"Method not found: {method}")
