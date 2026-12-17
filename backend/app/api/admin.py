"""Owner-only explicit backend management API (`/api/admin/*`)."""

from __future__ import annotations

import asyncio
from contextlib import suppress
import csv
from datetime import datetime, timedelta, timezone
import io
import logging
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import desc, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.security import sanitize_error_text
from app.db.base import utcnow
from app.db.models import (
    Annotation,
    AuditLog,
    BackgroundJob,
    CatalogOverride,
    DatasetItem,
    RawSample,
    TelemetryIngestCheckpoint,
)
from app.db.session import get_db
from app.core.scopes import MCP_SCOPES
from app.services.auth_service import (
    get_mcp_policy,
    get_roster_snapshot,
    import_candidates_recommended,
    list_access_requests,
    list_mcp_tokens,
    mutate_roster,
    record_audit,
    require_permission,
    review_access_request,
    revoke_mcp_token,
    revoke_user_mcp_tokens,
    update_mcp_policy,
    update_mcp_token,
    update_repo_access_policy,
)
from app.services.dataset.datasets import list_datasets
from app.services.dataset.leases import release_dataset_item
from app.services.dataset_curation import (
    purge_quarantined_sample,
    sync_samples_dir,
    triage_sample,
)
from app.services.dataset_legacy import import_legacy_datasets
from app.services.feedback_service import FeedbackService
from app.services.github_service import GitHubService
from app.services.glitchtip_service import GlitchTipService
from app.services.panel_service import load_base_catalog, load_effective_catalog
from app.services.telemetry_service import ingest_telemetry_dir

router = APIRouter(prefix="/api/admin", tags=["admin"])

logger = logging.getLogger(__name__)

# Catalog sections that back real security policy. They have dedicated, validated
# admin flows (POST /api/admin/mcp, POST /api/admin/access) and must never be writable
# through the generic catalog override endpoint, which would bypass every check.
RESERVED_CATALOG_SECTIONS = frozenset({"rbac_policy", "mcp_policy"})

# A CSV cell starting with one of these is interpreted as a formula by spreadsheet apps.
_CSV_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
# Leading whitespace is trimmed by some spreadsheet importers, so `" =1+1"` still
# evaluates. Anything in this set before a formula byte must be neutralized too.
_CSV_LEADING_IGNORED = " \t\r\n\f\v"


def _csv_safe(value: Any) -> str:
    text = "" if value is None else str(value)
    stripped = text.lstrip(_CSV_LEADING_IGNORED)
    if stripped.startswith(_CSV_FORMULA_PREFIXES):
        return "'" + text
    return text


def _as_utc(value: datetime | None) -> datetime | None:
    """Normalize a possibly-naive / possibly-non-UTC timestamp to aware UTC."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _dialect_name(db: AsyncSession) -> str:
    try:
        bind = db.get_bind()
        return str(getattr(getattr(bind, "dialect", None), "name", "") or "")
    except Exception:
        return ""


def _audit_status_clause(db: AsyncSession, want_ok: bool) -> Any:
    """SQL predicate matching AuditLog rows whose detail.ok equals `want_ok`.

    Missing `ok` defaults to True, mirroring the old Python filter.
    """
    if _dialect_name(db) == "postgresql":
        ok_expr = AuditLog.detail["ok"].as_boolean()
        return func.coalesce(ok_expr, True) == want_ok
    raw = func.json_extract(AuditLog.detail, "$.ok")
    if want_ok:
        return or_(raw.is_(None), raw == 1)
    return raw == 0


class AccessMutateBody(BaseModel):
    action: str  # set_tier | remove | block | unblock | sync_candidates | import_candidates | update_repo_policy
    login: str = ""
    github_id: int | None = None
    tier: str = ""
    note: str = ""
    auto_grant_repo_developers: bool | None = None
    repo_core_min_contributions: int | None = None


class McpAdminBody(BaseModel):
    action: str  # revoke_token | update_token | revoke_user_tokens | update_policy | approve_request | reject_request
    token_id: str = ""
    request_id: str = ""
    login: str = ""
    github_id: int | None = None
    label: str | None = None
    scopes: list[str] | None = None
    allowed_datasets: list[str] | None = None
    is_disabled: bool | None = None
    note: str = ""
    global_write_enabled: bool | None = None
    max_active_tokens_per_user: int | None = None
    max_token_ttl_days: int | None = None


class SyncTriggerBody(BaseModel):
    target: str  # telemetry | samples | releases | candidates | legacy_datasets


class CatalogOverrideBody(BaseModel):
    section: str
    key: str
    value: Any


class QuarantineActionBody(BaseModel):
    action: str  # restore | purge
    token: str
    restore_status: str = "pending"


class ForceUnlockBody(BaseModel):
    item_id: int


def _dir_stats(p: Path) -> dict[str, Any]:
    if not p.is_dir():
        return {"path": str(p), "exists": False, "file_count": 0, "total_bytes": 0}
    cnt = 0
    total = 0
    for item in p.rglob("*"):
        if item.is_file():
            cnt += 1
            try:
                total += item.stat().st_size
            except OSError:
                pass
    return {"path": str(p), "exists": True, "file_count": cnt, "total_bytes": total}


@router.get("/access")
async def admin_get_access(
    user: dict[str, Any] = Depends(require_permission("admin")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    return await get_roster_snapshot(db, settings)


@router.post("/access")
async def admin_mutate_access(
    body: AccessMutateBody,
    request: Request,
    user: dict[str, Any] = Depends(require_permission("admin")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    if body.action == "sync_candidates":
        gh = GitHubService(settings, http_client=getattr(request.app.state, "http_client", None))
        sync_res = await gh.sync_repo_candidates(db)
        snap = await get_roster_snapshot(db, settings)
        snap["sync_result"] = sync_res
        return JSONResponse(status_code=200, content=snap)

    if body.action == "update_repo_policy":
        await update_repo_access_policy(
            db,
            settings,
            actor=user["login"],
            auto_grant_repo_developers=body.auto_grant_repo_developers,
            repo_core_min_contributions=body.repo_core_min_contributions,
        )
        snap = await get_roster_snapshot(db, settings)
        return JSONResponse(status_code=200, content={"ok": True, **snap})

    if body.action == "import_candidates":
        import_res = await import_candidates_recommended(db, settings, actor=user["login"])
        snap = await get_roster_snapshot(db, settings)
        snap["import_result"] = import_res
        return JSONResponse(status_code=200, content={"ok": True, **snap})

    ok, err = await mutate_roster(
        db,
        settings,
        actor=user["login"],
        action=body.action,
        login=body.login,
        tier=body.tier,
        note=body.note,
        github_id=body.github_id,
    )
    if not ok:
        return JSONResponse(status_code=400, content={"ok": False, "error": err})
    snap = await get_roster_snapshot(db, settings)
    return JSONResponse(status_code=200, content={"ok": True, **snap})


@router.get("/mcp")
async def admin_get_mcp(
    user: dict[str, Any] = Depends(require_permission("admin")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    tokens = await list_mcp_tokens(db, include_revoked=True)
    reqs = await list_access_requests(db)
    policy = await get_mcp_policy(db)
    datasets = [{"id": d["id"], "name": d["name"], "task_type": d["task_type"]} for d in await list_datasets(db)]
    calls = (
        await db.execute(
            select(AuditLog)
            .where(AuditLog.category == "mcp", AuditLog.action == "tool_call")
            .order_by(desc(AuditLog.id))
            .limit(60)
        )
    ).scalars().all()
    since_24h = utcnow() - timedelta(hours=24)
    base_24h = (
        AuditLog.category == "mcp",
        AuditLog.action == "tool_call",
        AuditLog.ts >= since_24h,
    )
    calls_24h = int(
        (await db.execute(select(func.count()).select_from(AuditLog).where(*base_24h))).scalar_one()
    )
    failed_calls_24h = int(
        (
            await db.execute(
                select(func.count())
                .select_from(AuditLog)
                .where(*base_24h, _audit_status_clause(db, False))
            )
        ).scalar_one()
    )
    return {
        "ok": True,
        "stats": {
            "active_tokens": sum(1 for t in tokens if t["status"] == "active"),
            "disabled_tokens": sum(1 for t in tokens if t["status"] == "disabled"),
            "expired_tokens": sum(1 for t in tokens if t["status"] == "expired"),
            "pending_requests": sum(1 for r in reqs if r["status"] == "pending"),
            "calls_24h": calls_24h,
            "failed_calls_24h": failed_calls_24h,
        },
        "policy": policy,
        "scopes": MCP_SCOPES,
        "datasets": datasets,
        "tokens": tokens,
        "access_requests": reqs,
        "recent_calls": [
            {
                "id": c.id,
                "ts": int(_as_utc(c.ts).timestamp()),
                "actor": c.actor,
                "actor_tier": c.actor_tier,
                "target": c.target,
                "detail": c.detail,
            }
            for c in calls
        ],
    }


@router.post("/mcp")
async def admin_mutate_mcp(
    body: McpAdminBody,
    user: dict[str, Any] = Depends(require_permission("admin")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    if body.action == "revoke_token":
        ok, err = await revoke_mcp_token(db, token_id=body.token_id, actor=user["login"], is_owner=True)
        if not ok:
            return JSONResponse(status_code=400, content={"ok": False, "error": err})
    elif body.action == "update_token":
        ok, err, _ = await update_mcp_token(
            db,
            settings,
            token_id=body.token_id,
            actor=user["login"],
            is_owner=True,
            label=body.label,
            scopes=body.scopes,
            allowed_datasets=body.allowed_datasets,
            is_disabled=body.is_disabled,
        )
        if not ok:
            return JSONResponse(status_code=400, content={"ok": False, "error": err})
    elif body.action == "revoke_user_tokens":
        ok, _ = await revoke_user_mcp_tokens(
            db,
            target_login=body.login,
            actor=user["login"],
            github_id=body.github_id,
        )
        if not ok:
            return JSONResponse(status_code=400, content={"ok": False, "error": "invalid_login"})
    elif body.action == "update_policy":
        await update_mcp_policy(
            db,
            actor=user["login"],
            global_write_enabled=body.global_write_enabled,
            max_active_tokens_per_user=body.max_active_tokens_per_user,
            max_token_ttl_days=body.max_token_ttl_days,
        )
    elif body.action in ("approve_request", "reject_request"):
        decision = "approved" if body.action == "approve_request" else "rejected"
        ok, err, _ = await review_access_request(
            db,
            settings,
            request_id=body.request_id,
            decision=decision,
            reviewer=user["login"],
            note=body.note,
        )
        if not ok:
            return JSONResponse(status_code=400, content={"ok": False, "error": err})
    else:
        return JSONResponse(status_code=400, content={"ok": False, "error": "invalid_action"})

    data = await admin_get_mcp(user=user, db=db)
    return JSONResponse(status_code=200, content=data)


@router.get("/sync")
async def admin_get_sync(
    user: dict[str, Any] = Depends(require_permission("system_admin")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    cps = (await db.execute(select(TelemetryIngestCheckpoint).order_by(TelemetryIngestCheckpoint.filename))).scalars().all()
    jobs = (await db.execute(select(BackgroundJob).order_by(desc(BackgroundJob.id)).limit(40))).scalars().all()
    return {
        "ok": True,
        "checkpoints": [
            {
                "filename": c.filename,
                "byte_offset": c.byte_offset,
                "line_count": c.line_count,
                "updated_at": int(_as_utc(c.updated_at).timestamp()),
            }
            for c in cps
        ],
        "jobs": [
            {
                "id": j.id,
                "job_type": j.job_type,
                "status": j.status,
                "result": j.result,
                "error": j.error,
                "triggered_by": j.triggered_by,
                "created_at": int(_as_utc(j.created_at).timestamp()),
                "finished_at": int(_as_utc(j.finished_at).timestamp()) if j.finished_at else 0,
            }
            for j in jobs
        ],
    }


@router.post("/sync")
async def admin_trigger_sync(
    body: SyncTriggerBody,
    request: Request,
    user: dict[str, Any] = Depends(require_permission("system_admin")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    job = BackgroundJob(
        job_type=f"sync_{body.target}",
        status="running",
        payload={"target": body.target},
        triggered_by=user["login"],
        started_at=utcnow(),
    )
    db.add(job)
    await db.flush()
    # Capture the PK now: a service that rolls back (or an expired instance after
    # rollback) must not force a lazy load of `job.id` in the error path.
    job_id = int(job.id)

    client = getattr(request.app.state, "http_client", None)
    try:
        if body.target == "telemetry":
            res = await ingest_telemetry_dir(db, settings)
        elif body.target == "samples":
            res = await sync_samples_dir(db, settings)
        elif body.target == "releases":
            res = await GitHubService(settings, http_client=client).sync_official_releases(db, force=True)
        elif body.target == "candidates":
            res = await GitHubService(settings, http_client=client).sync_repo_candidates(db)
        elif body.target == "legacy_datasets":
            res = await import_legacy_datasets(db, settings, actor=user["login"])
        else:
            job.status = "failed"
            job.error = "unknown_sync_target"
            job.finished_at = utcnow()
            await db.commit()
            return JSONResponse(status_code=400, content={"ok": False, "error": "unknown_sync_target"})

        job.status = "succeeded"
        job.result = res
        job.finished_at = utcnow()
        # A sync service signals a partial failure in-body (`{"ok": False}`) instead of
        # raising; the job record must not claim success in that case.
        sync_ok = bool(res.get("ok", True)) if isinstance(res, dict) else True
        sync_error = ""
        if not sync_ok:
            job.status = "failed"
            sync_error = sanitize_error_text(str((res or {}).get("error") or "sync_incomplete"))
            job.error = sync_error
        await record_audit(
            db,
            actor=user["login"],
            actor_tier="owner",
            category="system",
            action=f"sync_{body.target}",
            target=body.target,
            detail=res,
        )
        await db.commit()
        return JSONResponse(
            status_code=200,
            content={
                "ok": sync_ok,
                "job_id": job_id,
                "result": res,
                "error": sync_error,
            },
        )
    except Exception as exc:
        # The failure may have left the session in a rolled-back-only state (a DB
        # error during an ingest, for instance): committing on it would raise
        # PendingRollbackError and mask the real cause, so reset the transaction and
        # record the failure in a fresh one.
        ref = uuid4().hex[:12]
        logger.exception("admin_sync_failed target=%s ref=%s", body.target, ref)
        error_text = f"sync_failed: {type(exc).__name__} (ref {ref})"
        with suppress(Exception):
            await db.rollback()
        with suppress(Exception):
            failed_job = await db.get(BackgroundJob, job_id)
            if failed_job is not None:
                failed_job.status = "failed"
                failed_job.error = error_text
                failed_job.finished_at = utcnow()
            else:
                db.add(
                    BackgroundJob(
                        id=job_id,
                        job_type=f"sync_{body.target}",
                        status="failed",
                        payload={"target": body.target},
                        error=error_text,
                        triggered_by=user["login"],
                        started_at=utcnow(),
                        finished_at=utcnow(),
                    )
                )
            await db.commit()
        return JSONResponse(
            status_code=500,
            content={"ok": False, "error": error_text, "error_ref": ref},
        )


@router.get("/health")
async def admin_health(
    request: Request,
    user: dict[str, Any] = Depends(require_permission("system_admin")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    db_ok = True
    try:
        await db.execute(select(1))
    except Exception:
        db_ok = False

    client = getattr(request.app.state, "http_client", None)
    gt_health = await GlitchTipService(settings, http_client=client).health()
    fb_health = await FeedbackService(settings, http_client=client).health()

    return {
        "ok": db_ok,
        "database": {"ok": db_ok, "dialect": str(db.bind.dialect.name) if db.bind else "unknown"},
        "glitchtip": gt_health,
        "feedback": fb_health,
        "github_oauth_configured": bool(settings.github_client_id and settings.github_client_secret),
        "github_relay_configured": bool(settings.github_relay_url and settings.github_relay_token),
        "storage": {
            "telemetry_dir": await asyncio.to_thread(_dir_stats, Path(settings.telemetry_dir)),
            "samples_dir": await asyncio.to_thread(_dir_stats, Path(settings.samples_dir)),
            "bundles_dir": await asyncio.to_thread(_dir_stats, Path(settings.bundles_dir)),
            "datasets_dir": await asyncio.to_thread(_dir_stats, Path(settings.datasets_dir)),
        },
    }


@router.get("/catalog")
async def admin_get_catalog(
    user: dict[str, Any] = Depends(require_permission("system_admin")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    overrides = (await db.execute(select(CatalogOverride))).scalars().all()
    effective = await load_effective_catalog(db)
    visible_effective = {
        k: v for k, v in effective.items() if k not in RESERVED_CATALOG_SECTIONS
    }
    visible_overrides = [o for o in overrides if o.section not in RESERVED_CATALOG_SECTIONS]
    return {
        "ok": True,
        "catalog": visible_effective,
        "overrides": [
            {
                "section": o.section,
                "key": o.key,
                "value": o.value,
                "updated_by": o.updated_by,
                "updated_at": int(_as_utc(o.updated_at).timestamp()),
            }
            for o in visible_overrides
        ],
    }


@router.put("/catalog")
async def admin_put_catalog_override(
    body: CatalogOverrideBody,
    user: dict[str, Any] = Depends(require_permission("system_admin")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    section = body.section.strip()
    key = body.key.strip()
    if not section or not key:
        return JSONResponse(status_code=400, content={"ok": False, "error": "invalid_catalog_key"})
    if section in RESERVED_CATALOG_SECTIONS:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": "reserved_catalog_section", "section": section},
        )
    base = load_base_catalog()
    base_section = base.get(section)
    if base_section is not None and not isinstance(base_section, dict):
        return JSONResponse(
            status_code=400, content={"ok": False, "error": "invalid_catalog_section"}
        )
    # Keep the override type consistent with the base catalog so downstream readers
    # (e.g. panel/catalog label lookups) can never blow up on an unexpected type.
    if isinstance(base_section, dict) and key in base_section:
        expected = type(base_section[key])
        if expected is dict and not isinstance(body.value, dict):
            return JSONResponse(
                status_code=400, content={"ok": False, "error": "invalid_catalog_value_type"}
            )
        if expected is str and not isinstance(body.value, str):
            return JSONResponse(
                status_code=400, content={"ok": False, "error": "invalid_catalog_value_type"}
            )
    if body.value is None:
        return JSONResponse(
            status_code=400, content={"ok": False, "error": "invalid_catalog_value_type"}
        )

    row = await db.get(CatalogOverride, (section, key))
    if row is None:
        row = CatalogOverride(
            section=section,
            key=key,
            value=body.value,
            updated_by=user["login"],
        )
        db.add(row)
    else:
        row.value = body.value
        row.updated_by = user["login"]
    await record_audit(
        db,
        actor=user["login"],
        actor_tier="owner",
        category="system",
        action="catalog_override",
        target=f"{section}:{key}",
        detail={"value": body.value},
    )
    await db.commit()
    return JSONResponse(status_code=200, content={"ok": True, "catalog": await load_effective_catalog(db)})


@router.delete("/catalog")
async def admin_delete_catalog_override(
    section: str = Query(...),
    key: str = Query(...),
    user: dict[str, Any] = Depends(require_permission("system_admin")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    sec = section.strip()
    k = key.strip()
    if sec in RESERVED_CATALOG_SECTIONS:
        return JSONResponse(
            status_code=400, content={"ok": False, "error": "reserved_catalog_section", "section": sec}
        )
    row = await db.get(CatalogOverride, (sec, k))
    if row is not None:
        await db.delete(row)
    await record_audit(
        db,
        actor=user["login"],
        actor_tier="owner",
        category="system",
        action="catalog_override_delete",
        target=f"{sec}:{k}",
        detail={"deleted": row is not None},
    )
    await db.commit()
    return JSONResponse(status_code=200, content={"ok": True})


@router.get("/curation/quarantine")
async def admin_list_quarantine(
    user: dict[str, Any] = Depends(require_permission("quarantine_purge")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    rows = (
        await db.execute(
            select(RawSample).where(RawSample.triage_status == "quarantine").order_by(desc(RawSample.triaged_at))
        )
    ).scalars().all()
    return {
        "ok": True,
        "total": len(rows),
        "items": [
            {
                "token": r.token,
                "scene": r.scene,
                "event": r.event,
                "lighting": r.lighting,
                "version": r.version,
                "triage_by": r.triage_by,
                "triage_source": r.triage_source,
                "triage_note": r.triage_note,
            }
            for r in rows
        ],
    }


@router.post("/curation/quarantine")
async def admin_handle_quarantine(
    body: QuarantineActionBody,
    user: dict[str, Any] = Depends(require_permission("quarantine_purge")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    if body.action == "purge":
        code, payload = await purge_quarantined_sample(db, settings, token=body.token, actor=user["login"])
        return JSONResponse(status_code=code, content=payload)
    if body.action == "restore":
        st = body.restore_status if body.restore_status in ("pending", "keep") else "pending"
        code, payload = await triage_sample(
            db,
            token=body.token,
            status=st,
            actor=user["login"],
            actor_tier="owner",
            source="human",
            note="Restored from quarantine",
        )
        return JSONResponse(status_code=code, content=payload)
    return JSONResponse(status_code=400, content={"ok": False, "error": "invalid_action"})


@router.get("/annotations/locks")
async def admin_annotation_locks(
    user: dict[str, Any] = Depends(require_permission("force_unlock")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    now = utcnow()
    locked_items = (
        await db.execute(select(DatasetItem).where(DatasetItem.lock_owner != ""))
    ).scalars().all()
    active_locks = [
        {
            "item_id": it.id,
            "dataset_id": it.dataset_id,
            "filename": it.filename,
            "lock_owner": it.lock_owner,
            "lock_expires_at": int(_as_utc(it.lock_expires_at).timestamp()) if it.lock_expires_at else 0,
            "expired": bool(not it.lock_expires_at or _as_utc(it.lock_expires_at) <= now),
        }
        for it in locked_items
    ]
    author_rows = (
        await db.execute(
            select(Annotation.author, Annotation.source, func.count(Annotation.id))
            .group_by(Annotation.author, Annotation.source)
        )
    ).all()
    return {
        "ok": True,
        "locks": active_locks,
        "annotator_stats": [
            {"author": a, "source": s, "submissions": int(c)} for a, s, c in author_rows
        ],
    }


@router.post("/annotations/locks")
async def admin_force_unlock(
    body: ForceUnlockBody,
    user: dict[str, Any] = Depends(require_permission("force_unlock")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await release_dataset_item(db, item_id=body.item_id, actor=user["login"], force=True)
    return JSONResponse(status_code=code, content=payload)


@router.get("/audit")
async def admin_audit_logs(
    category: str = Query(""),
    actor: str = Query(""),
    status: str = Query(""),
    limit: int = Query(100, ge=1, le=500),
    format: str = Query("json"),
    user: dict[str, Any] = Depends(require_permission("admin")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    stmt = select(AuditLog).order_by(desc(AuditLog.id))
    if category:
        stmt = stmt.where(AuditLog.category == category.strip())
    if actor:
        stmt = stmt.where(AuditLog.actor == actor.strip().lstrip("@").lower())
    if status in ("ok", "error"):
        stmt = stmt.where(_audit_status_clause(db, status == "ok"))
    stmt = stmt.limit(limit)
    rows = (await db.execute(stmt)).scalars().all()

    if format == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["id", "ts", "actor", "actor_tier", "category", "action", "target", "detail"])
        for r in rows:
            writer.writerow([
                r.id,
                _as_utc(r.ts).isoformat(),
                _csv_safe(r.actor),
                _csv_safe(r.actor_tier),
                _csv_safe(r.category),
                _csv_safe(r.action),
                _csv_safe(r.target),
                _csv_safe(r.detail),
            ])
        return Response(
            content=buf.getvalue(),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="audit_logs.csv"'},
        )

    return JSONResponse(
        content={
            "ok": True,
            "total": len(rows),
            "logs": [
                {
                    "id": r.id,
                    "ts": int(_as_utc(r.ts).timestamp()),
                    "actor": r.actor,
                    "actor_tier": r.actor_tier,
                    "category": r.category,
                    "action": r.action,
                    "target": r.target,
                    "detail": r.detail,
                }
                for r in rows
            ],
        }
    )
