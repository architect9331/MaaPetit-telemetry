"""Telemetry overview, features, release diff, recent failures, and releases endpoints."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import OfficialRelease
from app.db.session import get_db
from app.services.auth_service import get_current_user, require_tier
from app.services.telemetry_service import (
    filter_dashboard_for_tier,
    get_dashboard,
    get_recent_failures,
    get_release_diff,
)

router = APIRouter(prefix="/api", tags=["telemetry"])


@router.get("/dashboard")
async def api_dashboard(
    days: int = Query(7, ge=1, le=30),
    version: str = Query(""),
    include_unreleased: bool = Query(False),
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    # Only L3+ / Owner can request unreleased builds
    inc_unrel = bool(include_unreleased and int(user["tier_rank"]) >= 3)
    dash = await get_dashboard(db, days=days, version=version, include_unreleased=inc_unrel)
    return filter_dashboard_for_tier(dash, int(user["tier_rank"]))


@router.get("/diff")
async def api_diff(
    days: int = Query(14, ge=1, le=30),
    base: str = Query(""),
    target: str = Query(""),
    include_unreleased: bool = Query(False),
    user: dict[str, Any] = Depends(require_tier(2)),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    inc_unrel = bool(include_unreleased and int(user["tier_rank"]) >= 3)
    return await get_release_diff(
        db,
        days=days,
        base_version=base,
        target_version=target,
        include_unreleased=inc_unrel,
    )


@router.get("/telemetry/failures")
async def api_telemetry_failures(
    days: int = Query(7, ge=1, le=30),
    version: str = Query(""),
    action: str = Query(""),
    outcome: str = Query("all"),
    include_unreleased: bool = Query(False),
    limit: int = Query(80, ge=1, le=200),
    user: dict[str, Any] = Depends(require_tier(2)),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    inc_unrel = bool(include_unreleased and int(user["tier_rank"]) >= 3)
    return await get_recent_failures(
        db,
        days=days,
        version=version,
        action=action,
        outcome=outcome,
        include_unreleased=inc_unrel,
        limit=limit,
    )


@router.get("/releases")
async def api_releases(
    user: dict[str, Any] = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    rows = (await db.execute(select(OfficialRelease).order_by(desc(OfficialRelease.synced_at)))).scalars().all()
    return {
        "ok": True,
        "releases": [
            {
                "version": r.version,
                "tag_name": r.tag_name,
                "is_prerelease": r.is_prerelease,
                "source": r.source,
                "published_at": r.published_at.isoformat() if r.published_at else None,
            }
            for r in rows
        ],
    }
