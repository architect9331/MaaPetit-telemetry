"""Regression tests for review fixes in the data / labeling / MCP backend lane."""

from __future__ import annotations

import io
from pathlib import Path

from PIL import Image
import pytest
from sqlalchemy import select

from app.db.models import AuditLog, DatasetRelease, RawSample
from app.services import dataset_export as ds_export
from app.services.dataset_curation import query_samples, triage_sample
from app.services.imaging import (
    MAX_BOXES,
    MAX_POLYGONS,
    validate_polygons,
    validate_yolo_boxes,
)


def _png_bytes(color: tuple[int, int, int], size: tuple[int, int] = (32, 32)) -> bytes:
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


# --------------------------------------------------------------------------- #
# Item 9 - imaging input validation / limits
# --------------------------------------------------------------------------- #
def test_imaging_validation_rejects_non_finite_bool_and_oversized_payloads():
    cls = {0, 1}
    with pytest.raises(ValueError):
        validate_yolo_boxes([{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2, "conf": float("nan")}], cls)
    with pytest.raises(ValueError):
        validate_yolo_boxes([{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2, "conf": float("inf")}], cls)
    with pytest.raises(ValueError):
        validate_yolo_boxes([{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2, "conf": 1.5}], cls)
    with pytest.raises(ValueError):
        validate_yolo_boxes([{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2, "conf": True}], cls)
    with pytest.raises(ValueError):
        validate_yolo_boxes([{"cls": True, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}], cls)
    with pytest.raises(ValueError):
        validate_polygons([{"cls": 1, "points": [[None, 0.5], [0.5, 0.5], [0.5, 0.8]]}], cls)
    with pytest.raises(ValueError):
        validate_polygons([{"cls": 1, "points": [[0.1, 0.1], [0.9, float("nan")], [0.9, 0.9]]}], cls)
    with pytest.raises(ValueError):
        validate_yolo_boxes(
            [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}] * (MAX_BOXES + 1), cls
        )
    with pytest.raises(ValueError):
        validate_polygons(
            [{"cls": 1, "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9]]}] * (MAX_POLYGONS + 1), cls
        )

    boxes = validate_yolo_boxes(
        [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2, "conf": 0.91234}], cls
    )
    assert boxes[0]["conf"] == 0.9123
    polys = validate_polygons([{"cls": 1, "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9]], "conf": 0.5}], cls)
    assert polys[0]["conf"] == 0.5


# --------------------------------------------------------------------------- #
# Item 9 - create_dataset shares class validation
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_create_dataset_rejects_invalid_classes(test_env):
    client = test_env["client"]
    l3 = test_env["cookie_for"]("alice_maint", "maintainer")

    r_seg0 = await client.post(
        "/api/datasets",
        json={"id": "bad_seg", "name": "seg", "task_type": "seg", "classes": [{"id": 0, "name": "w", "label": "水"}]},
        cookies=l3,
    )
    assert r_seg0.status_code == 400
    assert r_seg0.json()["error"] == "class_id_out_of_range:0"

    r_dup = await client.post(
        "/api/datasets",
        json={
            "id": "bad_dup",
            "name": "dup",
            "task_type": "yolo",
            "classes": [
                {"id": 0, "name": "a", "label": "A"},
                {"id": 0, "name": "b", "label": "B"},
            ],
        },
        cookies=l3,
    )
    assert r_dup.status_code == 400
    assert "duplicate_class_id:0" in r_dup.json()["error"]

    r_bad_id = await client.post(
        "/api/datasets",
        json={"id": "bad_id", "name": "x", "task_type": "yolo", "classes": [{"id": "abc", "name": "a", "label": "A"}]},
        cookies=l3,
    )
    assert r_bad_id.status_code == 400
    assert r_bad_id.json()["error"] == "invalid_class_id"

    r_ok = await client.post(
        "/api/datasets",
        json={"id": "good_ds", "name": "ok", "task_type": "yolo", "classes": [{"id": 0, "name": "a", "label": "A"}]},
        cookies=l3,
    )
    assert r_ok.status_code == 201


# --------------------------------------------------------------------------- #
# Item 8 - quarantine and human triage guardrails
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_quarantine_and_human_triage_guardrails(test_env):
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    l3 = test_env["cookie_for"]("alice_maint", "maintainer")
    owner = test_env["cookie_for"]("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-120000_v0.2.6-beta.5_aabbccddeeff_111111111111.png").write_bytes(_png_bytes((10, 50, 90)))
    (sdir / "20261214-120001_v0.2.6-beta.5_aabbccddeeff_222222222222.png").write_bytes(_png_bytes((90, 50, 10)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    toks = [it["id"] for it in (await client.get("/api/samples", cookies=l3)).json()["items"]]
    tok1, tok2 = toks[0], toks[1]

    # L3 can quarantine, but cannot take a sample back out of quarantine.
    r_q = await client.post(f"/api/samples/{tok1}/triage", json={"status": "quarantine", "note": "uid"}, cookies=l3)
    assert r_q.status_code == 200
    r_restore_l3 = await client.post(f"/api/samples/{tok1}/triage", json={"status": "keep"}, cookies=l3)
    assert r_restore_l3.status_code == 403
    assert r_restore_l3.json()["error"] == "quarantine_owner_only"
    # Batch triage must fail closed and leave the quarantined sample untouched.
    r_batch = await client.post(
        "/api/samples/batch-triage", json={"tokens": [tok1, tok2], "status": "keep"}, cookies=l3
    )
    assert r_batch.status_code == 403
    assert r_batch.json()["error"] == "quarantine_owner_only"
    async with app.state.session_factory() as db:
        row = (await db.execute(select(RawSample).where(RawSample.token == tok1))).scalar_one()
        assert row.triage_status == "quarantine"

    # Owner restore path still works.
    r_owner = await client.post(
        "/api/admin/curation/quarantine", json={"action": "restore", "token": tok1, "restore_status": "keep"}, cookies=owner
    )
    assert r_owner.status_code == 200

    # Human decision -> AI agent cannot overwrite it.
    assert (await client.post(f"/api/samples/{tok1}/triage", json={"status": "keep"}, cookies=l3)).status_code == 200
    async with app.state.session_factory() as db:
        code, payload = await triage_sample(
            db,
            token=tok1,
            status="discard",
            actor="ai-agent",
            actor_tier="maintainer",
            source="ai_mcp",
        )
        assert code == 409
        assert payload["error"] == "human_triage_protected"
        rc, rp = await triage_sample(
            db,
            token=tok1,
            status="discard",
            actor="maintainer",
            actor_tier="maintainer",
            source="human",
            confidence=float("nan"),
        )
        assert rc == 400 and rp["error"] == "invalid_confidence"

    # MCP batch helper must never return quarantined samples.
    assert (await client.post(f"/api/samples/{tok2}/triage", json={"status": "quarantine"}, cookies=l3)).status_code == 200
    async with app.state.session_factory() as db:
        res = await query_samples(db, triage_status="", exclude_quarantine=True, limit=72)
        assert tok2 not in {it["id"] for it in res["items"]}


# --------------------------------------------------------------------------- #
# Item 10 - superseded release build must not clobber/delete newer ready ZIP
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_superseded_release_build_aborts_without_touching_new_zip(test_env, monkeypatch):
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    ds_id = "superseded_ds"
    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-130000_v0.2.6-beta.5_aabbccddeeff_123456789012.png").write_bytes(_png_bytes((40, 120, 80)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]
    await client.post(
        "/api/datasets",
        json={"id": ds_id, "name": ds_id, "task_type": "yolo", "classes": [{"id": 0, "name": "fish", "label": "鱼影"}]},
        cookies=l3,
    )
    await client.post("/api/samples/promote", json={"dataset_id": ds_id, "sample_tokens": [tok], "split": "train"}, cookies=l3)
    item = (await client.get(f"/api/datasets/{ds_id}/items", cookies=l3)).json()["items"][0]
    await client.post(
        f"/api/datasets/items/{item['id']}/annotations",
        json={"boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.3, "h": 0.3}], "auto_approve": True},
        cookies=l3,
    )
    archive_path = settings.datasets_dir / "archives" / f"{ds_id}-v1.zip"
    real_write = ds_export._write_dataset_archive_file

    async def _supersede_during_build(db, settings_, ds, zip_path, **kwargs):
        # Simulate another process reclaiming our stale reservation, publishing a
        # new ready row and writing its own ZIP to the shared archive path.
        async with app.state.session_factory() as db2:
            rows = (await db2.execute(select(DatasetRelease).where(DatasetRelease.status == "building"))).scalars().all()
            for row in rows:
                await db2.delete(row)
            await db2.flush()
            db2.add(
                DatasetRelease(
                    dataset_id=ds_id,
                    version_tag="v1",
                    item_count=1,
                    split_counts={"train": 1},
                    zip_filename=f"{ds_id}-v1.zip",
                    zip_rel_path=f"archives/{ds_id}-v1.zip",
                    zip_sha256="b" * 64,
                    zip_size_bytes=5,
                    status="ready",
                    created_by="other",
                )
            )
            await db2.commit()
        archive_path.parent.mkdir(parents=True, exist_ok=True)
        archive_path.write_bytes(b"B-ZIP")
        return await real_write(db, settings_, ds, zip_path, **kwargs)

    monkeypatch.setattr(ds_export, "_write_dataset_archive_file", _supersede_during_build)

    async with app.state.session_factory() as db:
        code, payload = await ds_export.build_dataset_release(
            db,
            settings,
            dataset_id=ds_id,
            version_tag="v1",
            actor="alice_maint",
            actor_tier="maintainer",
        )
    assert code == 409 and payload["error"] == "release_build_superseded"
    assert archive_path.read_bytes() == b"B-ZIP"
    async with app.state.session_factory() as db:
        rels = (await db.execute(select(DatasetRelease).where(DatasetRelease.dataset_id == ds_id))).scalars().all()
        assert len(rels) == 1 and rels[0].status == "ready" and rels[0].created_by == "other"


# --------------------------------------------------------------------------- #
# Item 11 - Owner release requires explicit force; audit only on real override
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_release_force_is_explicit_and_audited_only_on_conflict(test_env):
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")
    ds_id = "force_release_ds"

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-140000_v0.2.6-beta.5_aabbccddeeff_999999999999.png").write_bytes(_png_bytes((50, 80, 120)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]
    await client.post(
        "/api/datasets",
        json={"id": ds_id, "name": ds_id, "task_type": "yolo", "classes": [{"id": 0, "name": "fish", "label": "鱼影"}]},
        cookies=l3,
    )
    await client.post("/api/samples/promote", json={"dataset_id": ds_id, "sample_tokens": [tok], "split": "train"}, cookies=l3)
    item = (await client.get(f"/api/datasets/{ds_id}/items", cookies=l3)).json()["items"][0]

    assert (await client.post(f"/api/datasets/items/{item['id']}/claim", json={"client_session_id": "tab-a"}, cookies=l3)).status_code == 200

    # Owner's ordinary release must NOT silently force-unlock someone else's lock.
    r_no_force = await client.post(
        f"/api/datasets/items/{item['id']}/release", json={"client_session_id": "owner-tab"}, cookies=owner
    )
    assert r_no_force.status_code == 403
    assert r_no_force.json()["error"] == "locked_by_another_user"

    r_force = await client.post(
        f"/api/datasets/items/{item['id']}/release",
        json={"client_session_id": "owner-tab", "force": True},
        cookies=owner,
    )
    assert r_force.status_code == 200

    async with app.state.session_factory() as db:
        audits = (
            await db.execute(
                select(AuditLog).where(AuditLog.action == "force_unlock", AuditLog.target == str(item["id"]))
            )
        ).scalars().all()
        assert len(audits) == 1

    # Owner releasing their own (non-conflicting) lock must not add a force_unlock audit.
    assert (await client.post(f"/api/datasets/items/{item['id']}/claim", json={"client_session_id": "owner-tab"}, cookies=owner)).status_code == 200
    r_own = await client.post(
        f"/api/datasets/items/{item['id']}/release",
        json={"client_session_id": "owner-tab", "force": True},
        cookies=owner,
    )
    assert r_own.status_code == 200
    async with app.state.session_factory() as db:
        audits = (
            await db.execute(
                select(AuditLog).where(AuditLog.action == "force_unlock", AuditLog.target == str(item["id"]))
            )
        ).scalars().all()
        assert len(audits) == 1
