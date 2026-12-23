"""Diagnostics endpoints: GlitchTip issues/logs, Failure ZIP bundles, and Feedback portal bridge."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.db.session import get_db
from app.services.auth_service import record_audit, require_permission, require_tier
from app.services.bundles_service import BundlesService
from app.services.feedback_service import AttachmentTooLargeError, FeedbackService
from app.services.glitchtip_service import GlitchTipService

router = APIRouter(prefix="/api", tags=["diagnostics"])

logger = logging.getLogger(__name__)


def _glitchtip(request: Request, settings: Settings = Depends(get_settings)) -> GlitchTipService:
    return GlitchTipService(settings, http_client=getattr(request.app.state, "http_client", None))


def _feedback(request: Request, settings: Settings = Depends(get_settings)) -> FeedbackService:
    # FeedbackService holds no per-request state; its mock/upstream caches are
    # process-wide, so constructing it directly per request is cheap.
    return FeedbackService(settings, getattr(request.app.state, "http_client", None))


def _bundles(settings: Settings = Depends(get_settings)) -> BundlesService:
    return BundlesService(settings.bundles_dir)


class IssueActionBody(BaseModel):
    issue_id: str
    action: str  # status | note
    status: str = ""
    text: str = ""


class FeedbackPatchBody(BaseModel):
    status: str | None = None
    priority: str | None = None
    github_issue_url: str | None = None
    github_issue_number: int | None = None
    maintainer_note: str | None = None
    public_reply: str | None = None


@router.get("/errors")
async def api_errors(
    issue_status: str = Query("unresolved", alias="status"),
    limit: int = Query(40, ge=5, le=60),
    user: dict[str, Any] = Depends(require_tier(2)),
    gt: GlitchTipService = Depends(_glitchtip),
) -> dict[str, Any]:
    return await gt.get_issues(status=issue_status, limit=limit)


@router.get("/errors/detail")
async def api_errors_detail(
    id: str = Query(...),
    user: dict[str, Any] = Depends(require_tier(2)),
    gt: GlitchTipService = Depends(_glitchtip),
) -> JSONResponse:
    code, payload = await gt.get_issue_detail(id, tier_rank=int(user["tier_rank"]))
    return JSONResponse(status_code=code, content=payload)


@router.post("/errors/action")
async def api_errors_action(
    body: IssueActionBody,
    user: dict[str, Any] = Depends(require_permission("errors_triage")),
    gt: GlitchTipService = Depends(_glitchtip),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    if body.action == "status":
        code, payload = await gt.update_issue_status(body.issue_id, body.status)
    elif body.action == "note":
        code, payload = await gt.add_issue_note(body.issue_id, body.text, actor=user["login"])
    else:
        return JSONResponse(status_code=400, content={"ok": False, "error": "invalid_action"})
    if code == 200:
        await record_audit(
            db,
            actor=user["login"],
            actor_tier=user["tier"],
            category="bundle",
            action=f"glitchtip_{body.action}",
            target=body.issue_id,
            detail={"status": body.status},
            commit=True,
        )
    return JSONResponse(status_code=code, content=payload)


@router.get("/logs")
async def api_logs(
    q: str = Query(""),
    level: str = Query(""),
    trace_id: str = Query(""),
    hours: int = Query(24, ge=1, le=168),
    limit: int = Query(35, ge=1, le=80),
    user: dict[str, Any] = Depends(require_tier(2)),
    gt: GlitchTipService = Depends(_glitchtip),
) -> JSONResponse:
    code, payload = await gt.search_logs(query=q, level=level, trace_id=trace_id, hours=hours, limit=limit)
    return JSONResponse(status_code=code, content=payload)


# ---- Failure ZIP bundles (L3+) ----
@router.get("/bundles")
async def api_bundles(
    limit: int = Query(40, ge=1, le=100),
    user: dict[str, Any] = Depends(require_permission("bundles")),
    bundles: BundlesService = Depends(_bundles),
) -> dict[str, Any]:
    return await bundles.alist_recent(limit=limit)


@router.get("/bundles/inspect")
async def api_bundles_inspect(
    name: str = Query(...),
    user: dict[str, Any] = Depends(require_permission("bundles")),
    bundles: BundlesService = Depends(_bundles),
) -> JSONResponse:
    code, payload = await bundles.ainspect_bundle(name)
    return JSONResponse(status_code=code, content=payload)


@router.get("/bundles/entry")
async def api_bundles_entry(
    name: str = Query(...),
    entry: str = Query(...),
    user: dict[str, Any] = Depends(require_permission("bundles")),
    bundles: BundlesService = Depends(_bundles),
) -> Response:
    code, raw, ctype = await bundles.aread_entry_image(name, entry)
    if code != 200:
        raise HTTPException(status_code=code, detail="bundle_entry_error")
    return Response(content=raw, media_type=ctype)


@router.get("/bundles/download")
async def api_bundles_download(
    name: str = Query(...),
    user: dict[str, Any] = Depends(require_permission("bundles")),
    bundles: BundlesService = Depends(_bundles),
    db: AsyncSession = Depends(get_db),
) -> FileResponse:
    zpath = bundles.resolve_bundle_path(name)
    if zpath is None:
        raise HTTPException(status_code=404, detail="bundle_not_found")
    await record_audit(
        db,
        actor=user["login"],
        actor_tier=user["tier"],
        category="bundle",
        action="download_bundle",
        target=zpath.name,
        commit=True,
    )
    return FileResponse(path=zpath, filename=zpath.name, media_type="application/zip")


# ---- Feedback portal bridge ----
@router.get("/feedback/stats")
async def api_feedback_stats(
    user: dict[str, Any] = Depends(require_permission("feedback_read")),
    fb: FeedbackService = Depends(_feedback),
) -> JSONResponse:
    code, payload = await fb.get_stats()
    return JSONResponse(status_code=code, content=payload)


@router.get("/feedback/list")
async def api_feedback_list(
    fb_status: str = Query("all", alias="status"),
    category: str = Query(""),
    module: str = Query(""),
    source: str = Query(""),
    log_verification: str = Query(""),
    q: str = Query(""),
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    user: dict[str, Any] = Depends(require_permission("feedback_read")),
    fb: FeedbackService = Depends(_feedback),
) -> JSONResponse:
    code, payload = await fb.list_feedbacks(
        status=fb_status,
        category=category,
        module=module,
        source=source,
        log_verification=log_verification,
        q=q,
        limit=limit,
        offset=offset,
        tier_rank=int(user["tier_rank"]),
    )
    return JSONResponse(status_code=code, content=payload)


@router.get("/feedback/item/{ticket_id}")
async def api_feedback_get(
    ticket_id: str,
    user: dict[str, Any] = Depends(require_permission("feedback_read")),
    fb: FeedbackService = Depends(_feedback),
) -> JSONResponse:
    code, payload = await fb.get_feedback(ticket_id, tier_rank=int(user["tier_rank"]))
    return JSONResponse(status_code=code, content=payload)


@router.patch("/feedback/item/{ticket_id}")
async def api_feedback_patch(
    ticket_id: str,
    body: FeedbackPatchBody,
    user: dict[str, Any] = Depends(require_permission("feedback_triage")),
    fb: FeedbackService = Depends(_feedback),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await fb.update_feedback(
        ticket_id,
        body.model_dump(exclude_none=True),
        tier_rank=int(user["tier_rank"]),
    )
    if code == 200:
        await record_audit(
            db,
            actor=user["login"],
            actor_tier=user["tier"],
            category="feedback",
            action="triage_feedback",
            target=ticket_id,
            detail=body.model_dump(exclude_none=True),
            commit=True,
        )
    return JSONResponse(status_code=code, content=payload)


@router.delete("/feedback/item/{ticket_id}")
async def api_feedback_delete(
    ticket_id: str,
    user: dict[str, Any] = Depends(require_permission("feedback_delete")),
    fb: FeedbackService = Depends(_feedback),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await fb.delete_feedback(ticket_id)
    if code == 200:
        await record_audit(
            db,
            actor=user["login"],
            actor_tier=user["tier"],
            category="feedback",
            action="delete_feedback",
            target=ticket_id,
            commit=True,
        )
    return JSONResponse(status_code=code, content=payload)


@router.get("/feedback/attachment/{ticket_id}/{att_id}")
async def api_feedback_attachment(
    ticket_id: str,
    att_id: str,
    user: dict[str, Any] = Depends(require_permission("feedback_triage")),
    fb: FeedbackService = Depends(_feedback),
) -> Response:
    code, stream, payload = await fb.fetch_attachment(ticket_id, att_id)
    if stream is None:
        raise HTTPException(status_code=code, detail=str(payload.get("error") or "attachment_error"))

    async def _body():
        try:
            async for chunk in stream.aiter_bytes():
                yield chunk
        except AttachmentTooLargeError:
            # Headers are already on the wire, so there is no 413 left to send. Let the
            # exception escape instead of yielding a final chunk: that kills the
            # connection mid-transfer, so the client sees a broken download rather than
            # a cleanly-terminated 200 carrying a truncated (corrupt) file.
            logger.warning(
                "attachment_stream_aborted ticket=%s attachment=%s reason=too_large",
                ticket_id,
                att_id,
            )
            raise
        finally:
            # Runs on normal completion, on the abort above, and when the client
            # disconnects mid-transfer — a BackgroundTask alone is skipped when the
            # body generator is closed early, which leaked the upstream response.
            await stream.aclose()

    return StreamingResponse(
        _body(),
        status_code=200,
        media_type=stream.headers.get("Content-Type", "application/octet-stream"),
        headers=stream.headers,
    )


@router.get("/feedback/attest/{code}")
async def api_feedback_attest_lookup(
    code: str,
    user: dict[str, Any] = Depends(require_permission("feedback_read")),
    fb: FeedbackService = Depends(_feedback),
) -> JSONResponse:
    status_code, payload = await fb.get_attestation(code)
    return JSONResponse(status_code=status_code, content=payload)


@router.get("/feedback/reconcile/{ticket_id}")
async def api_feedback_reconcile(
    ticket_id: str,
    user: dict[str, Any] = Depends(require_permission("feedback_read")),
    fb: FeedbackService = Depends(_feedback),
    bundles: BundlesService = Depends(_bundles),
    gt: GlitchTipService = Depends(_glitchtip),
) -> JSONResponse:
    status_code, payload = await fb.reconcile_ticket(
        ticket_id,
        bundles_service=bundles,
        glitchtip_service=gt,
        tier_rank=int(user["tier_rank"]),
    )
    return JSONResponse(status_code=status_code, content=payload)
