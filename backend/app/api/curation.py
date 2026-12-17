"""Sample gallery & dataset curation API (L3+ / Owner only)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from app.core.config import Settings, get_settings
from app.core.security import safe_resolve_under
from app.db.models import RawSample
from app.db.session import get_db
from app.services.auth_service import require_permission
from app.services.dataset_curation import (
    batch_triage_samples,
    find_sample_duplicates,
    promote_samples_to_dataset,
    query_samples,
    triage_sample,
)
from app.services.dataset_export import export_samples_archive

router = APIRouter(prefix="/api/samples", tags=["curation"])


class TriageBody(BaseModel):
    status: str
    note: str = ""
    confidence: float | None = None


class BatchTriageBody(BaseModel):
    tokens: list[str] = Field(min_length=1, max_length=200)
    status: str
    note: str = ""


class PromoteBody(BaseModel):
    dataset_id: str
    sample_tokens: list[str] = Field(min_length=1, max_length=200)
    split: str = "train"


@router.get("")
async def api_samples_list(
    scene: str = Query(""),
    event: str = Query(""),
    lighting: str = Query(""),
    version: str = Query(""),
    triage_status: str = Query(""),
    include_unreleased: bool = Query(False),
    offset: int = Query(0, ge=0),
    limit: int = Query(36, ge=1, le=72),
    user: dict[str, Any] = Depends(require_permission("samples")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    return await query_samples(
        db,
        scene=scene,
        event=event,
        lighting=lighting,
        version=version,
        triage_status=triage_status,
        include_unreleased=include_unreleased,
        offset=offset,
        limit=limit,
    )


@router.get("/duplicates")
async def api_samples_duplicates(
    max_hamming: int = Query(4, ge=0, le=16),
    limit: int = Query(50, ge=1, le=100),
    user: dict[str, Any] = Depends(require_permission("curate")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    return await find_sample_duplicates(db, max_hamming=max_hamming, limit=limit)


def _cleanup_temp_file(path: Path) -> None:
    path.unlink(missing_ok=True)


@router.get("/export")
async def api_samples_export(
    format: str = Query("zip"),
    triage_status: str = Query(""),
    scene: str = Query(""),
    lighting: str = Query(""),
    tokens: str = Query(""),
    user: dict[str, Any] = Depends(require_permission("samples")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> Response:
    tok_list = [t.strip() for t in tokens.split(",") if t.strip()] if tokens else None
    code, data_or_err, fname = await export_samples_archive(
        db,
        settings,
        fmt="csv" if format == "csv" else "zip",
        triage_status=triage_status,
        scene=scene,
        lighting=lighting,
        tokens=tok_list,
        actor=user["login"],
        actor_tier=user["tier"],
    )
    if code == 200 and isinstance(data_or_err, Path):
        return FileResponse(
            path=data_or_err,
            filename=fname,
            media_type="application/zip",
            background=BackgroundTask(_cleanup_temp_file, data_or_err),
        )
    if code == 200 and isinstance(data_or_err, (bytes, bytearray)):
        return Response(
            content=bytes(data_or_err),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{fname}"'},
        )
    return JSONResponse(status_code=code, content=data_or_err)


@router.get("/image")
@router.get("/{token}/image")
async def api_sample_image(
    token: str = "",
    id: str = Query(""),
    user: dict[str, Any] = Depends(require_permission("samples")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> FileResponse:
    tok = (token or id).strip()
    sample = (await db.execute(select(RawSample).where(RawSample.token == tok))).scalar_one_or_none()
    if sample is None:
        raise HTTPException(status_code=404, detail="sample_not_found")
    fpath = safe_resolve_under(Path(settings.samples_dir), sample.rel_path)
    if fpath is None or not fpath.is_file():
        raise HTTPException(status_code=404, detail="sample_file_missing")
    ctype = "image/png" if fpath.suffix.lower() == ".png" else "image/jpeg"
    return FileResponse(path=fpath, media_type=ctype)


@router.post("/{token}/triage")
async def api_sample_triage(
    token: str,
    body: TriageBody,
    user: dict[str, Any] = Depends(require_permission("curate")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await triage_sample(
        db,
        token=token,
        status=body.status,
        actor=user["login"],
        actor_tier=user["tier"],
        source="human",
        note=body.note,
        confidence=body.confidence,
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/batch-triage")
async def api_samples_batch_triage(
    body: BatchTriageBody,
    user: dict[str, Any] = Depends(require_permission("curate")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await batch_triage_samples(
        db,
        tokens=body.tokens,
        status=body.status,
        actor=user["login"],
        actor_tier=user["tier"],
        source="human",
        note=body.note,
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/promote")
async def api_samples_promote(
    body: PromoteBody,
    user: dict[str, Any] = Depends(require_permission("curate")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    code, payload = await promote_samples_to_dataset(
        db,
        settings,
        dataset_id=body.dataset_id,
        sample_tokens=body.sample_tokens,
        split=body.split,
        actor=user["login"],
        actor_tier=user["tier"],
    )
    return JSONResponse(status_code=code, content=payload)
