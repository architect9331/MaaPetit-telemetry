"""Tests for legacy v2 -> v3 PostgreSQL migration CLI."""

from __future__ import annotations

import hashlib
import io
import json
from datetime import datetime, timezone
from pathlib import Path
import zipfile

from PIL import Image
import pytest

from sqlalchemy import select

from app.core.config import Settings
from app.db.models import AccessRequest, McpToken
from app.db.session import create_engine_and_sessionmaker
from scripts.migrate_legacy import run_migration


@pytest.mark.asyncio
async def test_legacy_migration_end_to_end(tmp_path: Path):
    data_dir = tmp_path / "state"
    telemetry_dir = tmp_path / "telemetry"
    samples_dir = tmp_path / "samples"
    datasets_dir = tmp_path / "datasets"
    for d in (data_dir, telemetry_dir, samples_dir, datasets_dir):
        d.mkdir(parents=True)

    # 1. Legacy access_roster.json
    (data_dir / "access_roster.json").write_text(
        json.dumps({
            "schema_version": 2,
            "members": {"legacy_maint": {"tier": "maintainer", "added_at": 1700000000, "note": "v2"}},
            "blocked": ["bad_actor"],
        }),
        encoding="utf-8",
    )

    # 2. Legacy mcp_tokens.json
    (data_dir / "mcp_tokens.json").write_text(
        json.dumps({
            "tokens": [
                {"id": "tok123", "hash": "a" * 64, "prefix": "mpt_abc…1234", "login": "legacy_maint", "label": "Cursor", "created_at": 1700000000}
            ]
        }),
        encoding="utf-8",
    )

    # 3. Legacy access_requests.json
    (data_dir / "access_requests.json").write_text(
        json.dumps({
            "requests": [
                {"id": "req_legacy1", "login": "newdev", "current_tier": "contributor", "requested_tier": "core", "reason": "debug", "status": "pending", "created_at": 1700000000},
                {
                    "id": "req_legacy2",
                    "login": "olddev",
                    "current_tier": "contributor",
                    "requested_tier": "core",
                    "reason": "legacy approval",
                    "status": "approved",
                    "created_at": 1700000000,
                    "decided_by": "architect9331",
                    "decision_note": "looks good",
                    "decided_at": 1700000100,
                },
            ]
        }),
        encoding="utf-8",
    )

    # 4. Legacy telemetry JSONL
    (telemetry_dir / "20261214.jsonl").write_text(
        json.dumps({"ts": "2026-12-14T10:00:00Z", "kind": "task_summary", "version": "0.2.6-beta.5", "client": "x1", "data": {"action": "maapetit.fishing", "outcome": "completed", "duration_s": 50}}),
        encoding="utf-8",
    )

    # 5. Legacy dataset manifest + YOLO image/label + ZIP
    ds_img_dir = datasets_dir / "fish_det_legacy" / "images" / "train"
    ds_lbl_dir = datasets_dir / "fish_det_legacy" / "labels" / "train"
    ds_arch_dir = datasets_dir / "archives"
    for d in (ds_img_dir, ds_lbl_dir, ds_arch_dir):
        d.mkdir(parents=True)

    buf = io.BytesIO()
    Image.new("RGB", (32, 32), (10, 20, 30)).save(buf, format="PNG")
    (ds_img_dir / "frame1.png").write_bytes(buf.getvalue())
    (ds_lbl_dir / "frame1.txt").write_text("0 0.5 0.5 0.2 0.2\n", encoding="utf-8")

    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w") as zf:
        zf.writestr("images/train/frame1.png", buf.getvalue())
    (ds_arch_dir / "fish_det_legacy.zip").write_bytes(zbuf.getvalue())

    (datasets_dir / "manifest.json").write_text(
        json.dumps({
            "datasets": [
                {
                    "id": "fish_det_legacy",
                    "name": "Legacy Fish Det",
                    "task_type": "yolo",
                    "classes": [{"id": 0, "name": "fish", "label": "鱼影", "color": [0, 255, 0, 200]}],
                    "zip_filename": "fish_det_legacy.zip",
                    "zip_sha256": hashlib.sha256(zbuf.getvalue()).hexdigest(),
                    "total_items": 1,
                    "splits": {"train": 1},
                }
            ]
        }),
        encoding="utf-8",
    )

    db_path = tmp_path / "migrated.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path}",
        data_dir=data_dir,
        telemetry_dir=telemetry_dir,
        samples_dir=samples_dir,
        datasets_dir=datasets_dir,
        enable_network_sync=False,
    )

    res = await run_migration(settings, create_tables=True)
    assert res["roster_imported"] == 1
    assert res["blocked_imported"] == 1
    assert res["mcp_tokens_imported"] == 1
    assert res["access_requests_imported"] == 2
    assert res["telemetry"]["inserted"] == 1
    assert res["datasets"]["datasets"] == 1
    assert res["datasets"]["items"] == 1

    # Verify v2 decided_* fields are preserved and legacy token scopes are canonical.
    engine, session_factory = create_engine_and_sessionmaker(settings.database_url)
    try:
        async with session_factory() as db:
            req = (
                await db.execute(select(AccessRequest).where(AccessRequest.id == "req_legacy2"))
            ).scalar_one()
            assert req.reviewed_by == "architect9331"
            assert req.review_note == "looks good"
            assert req.reviewed_at is not None
            reviewed_naive = req.reviewed_at.replace(tzinfo=None)
            assert reviewed_naive == datetime.fromtimestamp(1700000100, tz=timezone.utc).replace(tzinfo=None)

            tok = (await db.execute(select(McpToken).where(McpToken.id == "tok123"))).scalar_one()
            # legacy_maint is a maintainer (L3) in the roster -> read scopes for L3.
            assert tok.scopes == ["telemetry:read", "diagnostics:read", "dataset:read"]
    finally:
        await engine.dispose()
