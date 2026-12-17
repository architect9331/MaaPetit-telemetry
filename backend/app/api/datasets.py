"""Datasets, online annotation locking, versioned labeling, review, and ZIP releases API (L3+ / Owner)."""

from __future__ import annotations

from datetime import timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from app.core.config import Settings, get_settings
from app.core.security import safe_resolve_under
from app.db.models import Dataset, DatasetItem, DatasetRelease
from app.db.session import get_db
from app.services.auth_service import record_audit, require_permission
from app.services.dataset.datasets import (
    auto_split_dataset,
    batch_update_dataset_items,
    create_dataset,
    list_datasets,
    update_dataset_classes,
)
from app.services.dataset.items import query_dataset_items, resolve_dataset_file
from app.services.dataset.leases import (
    claim_dataset_item,
    claim_next_dataset_item,
    release_dataset_item,
)
from app.services.dataset.mutations import (
    get_annotation_history,
    review_dataset_item,
    rollback_annotation,
    submit_annotation,
)
from app.services.dataset_export import (
    build_dataset_release,
    delete_dataset_release,
    export_dataset_adhoc,
    list_all_releases,
)

router = APIRouter(prefix="/api/datasets", tags=["datasets"])


class CreateDatasetBody(BaseModel):
    id: str
    name: str
    task_type: str = "yolo"  # yolo | seg
    description: str = ""
    classes: list[dict[str, Any]] = Field(min_length=1)


class SubmitAnnotationBody(BaseModel):
    boxes: list[dict[str, Any]] = Field(default_factory=list)
    polygons: list[dict[str, Any]] = Field(default_factory=list)
    brush_masks: list[dict[str, Any]] | None = None
    note: str = ""
    as_draft: bool = False
    auto_approve: bool = False
    base_version: int | None = None
    client_session_id: str = ""
    keep_lock: bool = False
    force_overwrite: bool = False


class ReviewBody(BaseModel):
    decision: str  # approved | rejected
    note: str = ""
    client_session_id: str = ""
    base_version: int | None = None
    expected_status: str | None = None


class RollbackBody(BaseModel):
    version: int = Field(ge=1)
    client_session_id: str = ""


class ReleaseBody(BaseModel):
    version_tag: str
    export_format: str = "standard"
    include_statuses: list[str] | None = None
    splits: list[str] | None = None


class BatchItemsBody(BaseModel):
    item_ids: list[int] = Field(min_length=1, max_length=200)
    action: str  # set_split | approve | reject | reset_pending | delete
    split: str = ""
    note: str = ""


class AutoSplitBody(BaseModel):
    train_ratio: int = Field(default=80, ge=0, le=100)
    val_ratio: int = Field(default=15, ge=0, le=100)
    test_ratio: int = Field(default=5, ge=0, le=100)
    seed: int = 42
    status_filter: str = ""


class UpdateClassesBody(BaseModel):
    classes: list[dict[str, Any]] = Field(min_length=1, max_length=255)
    base_classes_version: int | None = None


class ClaimBody(BaseModel):
    client_session_id: str = ""
    takeover_own: bool = False


class ReleaseBody2(BaseModel):
    client_session_id: str = ""
    force: bool = False


class ClaimNextBody(BaseModel):
    client_session_id: str = ""
    exclude_item_id: int | None = None
    status: str = ""
    after_id: int | None = None


class PreannotationItem(BaseModel):
    item_id: int
    boxes: list[dict[str, Any]] = Field(default_factory=list)
    polygons: list[dict[str, Any]] = Field(default_factory=list)
    brush_masks: list[dict[str, Any]] | None = None
    model_hint: str = "preannotation"
    confidence: float | None = None


class PreannotationImportBody(BaseModel):
    items: list[PreannotationItem] = Field(min_length=1, max_length=200)


@router.get("")
async def api_datasets_list(
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    ds_list = await list_datasets(db)
    return {"ok": True, "available": len(ds_list) > 0, "datasets": ds_list}


@router.post("")
async def api_datasets_create(
    body: CreateDatasetBody,
    user: dict[str, Any] = Depends(require_permission("dataset_manage")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await create_dataset(
        db,
        dataset_id=body.id,
        name=body.name,
        task_type=body.task_type,
        classes=body.classes,
        description=body.description,
        actor=user["login"],
        actor_tier=user["tier"],
    )
    return JSONResponse(status_code=code, content=payload)


@router.get("/file")
@router.get("/file/{token}")
async def api_datasets_file(
    token: str = "",
    id: str = Query(""),
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> FileResponse:
    tok = (token or id).strip()
    fpath, ctype = await resolve_dataset_file(db, settings, tok)
    if fpath is None:
        raise HTTPException(status_code=404, detail="dataset_file_not_found")
    return FileResponse(path=fpath, media_type=ctype)


@router.get("/download")
async def api_datasets_download_legacy(
    id: str = Query(...),
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> FileResponse:
    rel = (
        await db.execute(
            select(DatasetRelease)
            .where(DatasetRelease.dataset_id == id.strip(), DatasetRelease.status == "ready")
            .order_by(desc(DatasetRelease.id))
            .limit(1)
        )
    ).scalar_one_or_none()
    if rel is None:
        raise HTTPException(status_code=404, detail="dataset_archive_not_found")
    zpath = safe_resolve_under(Path(settings.datasets_dir), rel.zip_rel_path)
    if zpath is None or not zpath.is_file():
        raise HTTPException(status_code=404, detail="dataset_archive_file_missing")
    await record_audit(
        db,
        actor=user["login"],
        actor_tier=user["tier"],
        category="dataset",
        action="download_zip",
        target=f"{rel.dataset_id}:{rel.version_tag}",
        commit=True,
    )
    return FileResponse(path=zpath, filename=rel.zip_filename, media_type="application/zip")


@router.get("/releases")
async def api_all_dataset_releases(
    dataset_id: str = Query(""),
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    rows = await list_all_releases(db, dataset_id=dataset_id)
    return {"ok": True, "releases": rows}


@router.patch("/{dataset_id}/classes")
async def api_datasets_update_classes(
    dataset_id: str,
    body: UpdateClassesBody,
    user: dict[str, Any] = Depends(require_permission("dataset_manage")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await update_dataset_classes(
        db,
        dataset_id=dataset_id,
        classes=body.classes,
        base_classes_version=body.base_classes_version,
        actor=user["login"],
        actor_tier=user["tier"],
    )
    return JSONResponse(status_code=code, content=payload)


@router.get("/{dataset_id}/items")
async def api_datasets_items(
    dataset_id: str,
    split: str = Query(""),
    item_status: str = Query("", alias="status"),
    q: str = Query(""),
    offset: int = Query(0, ge=0),
    limit: int = Query(24, ge=1, le=120),
    available_only: bool = Query(False),
    client_session_id: str = Query(""),
    locate_item_id: int | None = Query(None),
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await query_dataset_items(
        db,
        dataset_id,
        split=split,
        status=item_status,
        q=q,
        offset=offset,
        limit=limit,
        actor=user["login"],
        available_only=available_only,
        client_session_id=client_session_id,
        locate_item_id=locate_item_id,
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/{dataset_id}/items/batch")
async def api_dataset_items_batch(
    dataset_id: str,
    body: BatchItemsBody,
    user: dict[str, Any] = Depends(require_permission("dataset_manage")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    code, payload = await batch_update_dataset_items(
        db,
        settings,
        dataset_id=dataset_id,
        item_ids=body.item_ids,
        action=body.action,
        split=body.split,
        note=body.note,
        actor=user["login"],
        actor_tier=user["tier"],
        force=bool(user.get("permissions", {}).get("force_unlock")),
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/{dataset_id}/auto-split")
async def api_dataset_auto_split(
    dataset_id: str,
    body: AutoSplitBody,
    user: dict[str, Any] = Depends(require_permission("dataset_manage")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await auto_split_dataset(
        db,
        dataset_id=dataset_id,
        train_ratio=body.train_ratio,
        val_ratio=body.val_ratio,
        test_ratio=body.test_ratio,
        seed=body.seed,
        status_filter=body.status_filter,
        actor=user["login"],
        actor_tier=user["tier"],
    )
    return JSONResponse(status_code=code, content=payload)


def _cleanup_temp_file(path: Path) -> None:
    path.unlink(missing_ok=True)


@router.get("/{dataset_id}/export")
async def api_dataset_adhoc_export(
    dataset_id: str,
    format: str = Query("standard"),
    statuses: str = Query("approved"),
    splits: str = Query(""),
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> Response:
    status_list = [s.strip() for s in statuses.split(",") if s.strip()] if statuses else []
    split_list = [s.strip() for s in splits.split(",") if s.strip()] if splits else []
    code, data_or_err, fname = await export_dataset_adhoc(
        db,
        settings,
        dataset_id=dataset_id,
        export_format=format,
        include_statuses=status_list,
        splits=split_list,
        actor=user["login"],
        actor_tier=user["tier"],
    )
    if code != 200 or not isinstance(data_or_err, Path):
        return JSONResponse(status_code=code, content=data_or_err)
    return FileResponse(
        path=data_or_err,
        filename=fname,
        media_type="application/zip",
        background=BackgroundTask(_cleanup_temp_file, data_or_err),
    )


@router.post("/{dataset_id}/claim-next")
async def api_dataset_claim_next(
    dataset_id: str,
    body: ClaimNextBody | None = Body(default=None),
    status_filter: str = Query("", alias="status"),
    after_id_query: int | None = Query(None, alias="after_id"),
    user: dict[str, Any] = Depends(require_permission("annotate")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    effective_status = body.status if body and body.status else status_filter
    effective_after_id = (
        body.after_id
        if body and body.after_id is not None
        else after_id_query
    )
    code, payload = await claim_next_dataset_item(
        db,
        settings,
        dataset_id=dataset_id,
        actor=user["login"],
        session_id=body.client_session_id if body else "",
        exclude_item_id=body.exclude_item_id if body else None,
        status=effective_status,
        after_id=effective_after_id,
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/items/{item_id}/claim")
async def api_item_claim(
    item_id: int,
    body: ClaimBody | None = Body(default=None),
    user: dict[str, Any] = Depends(require_permission("annotate")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    code, payload = await claim_dataset_item(
        db,
        settings,
        item_id=item_id,
        actor=user["login"],
        session_id=body.client_session_id if body else "",
        allow_own_takeover=bool(body.takeover_own) if body else False,
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/items/{item_id}/release")
async def api_item_release(
    item_id: int,
    body: ReleaseBody2 | None = Body(default=None),
    user: dict[str, Any] = Depends(require_permission("annotate")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    force_requested = bool(body.force) if body else False
    can_force = bool(user.get("permissions", {}).get("force_unlock"))
    code, payload = await release_dataset_item(
        db,
        item_id=item_id,
        actor=user["login"],
        session_id=body.client_session_id if body else "",
        force=force_requested and can_force,
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/items/{item_id}/annotations")
async def api_item_submit_annotation(
    item_id: int,
    body: SubmitAnnotationBody,
    user: dict[str, Any] = Depends(require_permission("annotate")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    code, payload = await submit_annotation(
        db,
        settings,
        item_id=item_id,
        actor=user["login"],
        actor_tier=user["tier"],
        source="human",
        boxes=body.boxes,
        polygons=body.polygons,
        brush_masks=body.brush_masks,
        note=body.note,
        as_draft=body.as_draft,
        auto_approve=body.auto_approve,
        base_version=body.base_version,
        session_id=body.client_session_id,
        keep_lock=body.keep_lock,
        force_overwrite=body.force_overwrite,
    )
    return JSONResponse(status_code=code, content=payload)


@router.get("/items/{item_id}/annotations")
async def api_item_history(
    item_id: int,
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await get_annotation_history(db, item_id)
    return JSONResponse(status_code=code, content=payload)


@router.post("/items/{item_id}/rollback")
async def api_item_rollback(
    item_id: int,
    body: RollbackBody,
    user: dict[str, Any] = Depends(require_permission("annotate")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    code, payload = await rollback_annotation(
        db,
        settings,
        item_id=item_id,
        target_version=body.version,
        actor=user["login"],
        actor_tier=user["tier"],
        session_id=body.client_session_id,
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/items/{item_id}/review")
async def api_item_review(
    item_id: int,
    body: ReviewBody,
    user: dict[str, Any] = Depends(require_permission("annotation_review")),
    db: AsyncSession = Depends(get_db),
) -> JSONResponse:
    code, payload = await review_dataset_item(
        db,
        item_id=item_id,
        reviewer=user["login"],
        reviewer_tier=user["tier"],
        decision=body.decision,
        note=body.note,
        session_id=body.client_session_id,
        base_version=body.base_version,
        expected_status=body.expected_status,
    )
    return JSONResponse(status_code=code, content=payload)


@router.post("/{dataset_id}/preannotations/import")
async def api_import_preannotations(
    dataset_id: str,
    body: PreannotationImportBody,
    user: dict[str, Any] = Depends(require_permission("annotate")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    ds = await db.get(Dataset, dataset_id.strip())
    if ds is None:
        return JSONResponse(status_code=404, content={"ok": False, "error": "dataset_not_found"})

    # Every entry must belong to the dataset named in the path — otherwise this
    # endpoint would let a caller write annotations into any other dataset (IDOR).
    requested_ids = sorted({int(e.item_id) for e in body.items if int(e.item_id) > 0})
    owned_ids: set[int] = set()
    if requested_ids:
        rows = (
            await db.execute(
                select(DatasetItem.id).where(
                    DatasetItem.dataset_id == ds.id,
                    DatasetItem.id.in_(requested_ids),
                )
            )
        ).all()
        owned_ids = {int(r[0]) for r in rows}
    foreign_ids = [i for i in requested_ids if i not in owned_ids]
    if foreign_ids:
        return JSONResponse(
            status_code=404,
            content={
                "ok": False,
                "error": "item_not_in_dataset",
                "dataset_id": ds.id,
                "item_ids": foreign_ids[:50],
            },
        )

    saved = 0
    errors: list[dict[str, Any]] = []
    for entry in body.items:
        # Bulk preannotation import is an offline batch path, so it uses its own
        # `preannotation` source instead of `ai_mcp` (which requires an actively
        # held per-item lock and would therefore always fail with lock_required).
        # The human-in-the-loop guardrails (never auto-approve, never overwrite a
        # human-approved/in-review item) still apply to this source.
        code, res = await submit_annotation(
            db,
            settings,
            item_id=entry.item_id,
            actor=user["login"],
            actor_tier=user["tier"],
            source="preannotation",
            boxes=entry.boxes,
            polygons=entry.polygons,
            brush_masks=entry.brush_masks,
            model_hint=entry.model_hint,
            confidence=entry.confidence,
            as_draft=True,
            auto_approve=False,
        )
        if code == 200:
            saved += 1
        else:
            errors.append({"item_id": entry.item_id, "error": res.get("error")})
    return JSONResponse(status_code=200, content={"ok": True, "saved": saved, "errors": errors})


@router.get("/{dataset_id}/releases")
async def api_dataset_releases(
    dataset_id: str,
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    rows = (
        await db.execute(
            select(DatasetRelease)
            .where(
                DatasetRelease.dataset_id == dataset_id.strip(),
                DatasetRelease.status != "building",
            )
            .order_by(desc(DatasetRelease.id))
        )
    ).scalars().all()
    return {
        "ok": True,
        "releases": [
            {
                "id": r.id,
                "dataset_id": r.dataset_id,
                "version_tag": r.version_tag,
                "item_count": r.item_count,
                "split_counts": r.split_counts,
                "zip_filename": r.zip_filename,
                "zip_sha256": r.zip_sha256,
                "zip_size_bytes": r.zip_size_bytes,
                "status": r.status,
                "created_by": r.created_by,
                "created_at": int(
                    (r.created_at if r.created_at.tzinfo else r.created_at.replace(tzinfo=timezone.utc)).timestamp()
                ),
            }
            for r in rows
        ],
    }


@router.post("/{dataset_id}/releases")
async def api_dataset_create_release(
    dataset_id: str,
    body: ReleaseBody,
    user: dict[str, Any] = Depends(require_permission("dataset_release")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    code, payload = await build_dataset_release(
        db,
        settings,
        dataset_id=dataset_id,
        version_tag=body.version_tag,
        export_format=body.export_format,
        include_statuses=body.include_statuses,
        splits=body.splits,
        actor=user["login"],
        actor_tier=user["tier"],
    )
    return JSONResponse(status_code=code, content=payload)


@router.delete("/{dataset_id}/releases/{release_id}")
async def api_dataset_delete_release(
    dataset_id: str,
    release_id: int,
    user: dict[str, Any] = Depends(require_permission("dataset_release")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    code, payload = await delete_dataset_release(
        db,
        settings,
        dataset_id=dataset_id,
        release_id=release_id,
        actor=user["login"],
        actor_tier=user["tier"],
    )
    return JSONResponse(status_code=code, content=payload)


@router.get("/{dataset_id}/releases/{release_id}/download")
async def api_dataset_download_release(
    dataset_id: str,
    release_id: int,
    user: dict[str, Any] = Depends(require_permission("datasets")),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> FileResponse:
    rel = await db.get(DatasetRelease, release_id)
    if rel is None or rel.dataset_id != dataset_id.strip() or rel.status == "building":
        raise HTTPException(status_code=404, detail="release_not_found")
    zpath = safe_resolve_under(Path(settings.datasets_dir), rel.zip_rel_path)
    if zpath is None or not zpath.is_file():
        raise HTTPException(status_code=404, detail="release_archive_missing")
    await record_audit(
        db,
        actor=user["login"],
        actor_tier=user["tier"],
        category="dataset",
        action="download_zip",
        target=f"{rel.dataset_id}:{rel.version_tag}",
        commit=True,
    )
    return FileResponse(path=zpath, filename=rel.zip_filename, media_type="application/zip")
