"""Second-round PR review regressions for the dataset/imaging lane.

Covers review items 6-10:
- quarantine samples stay out of the AI duplicate-hint path (`include_duplicates`);
- the Owner's MCP token can never move AI-quarantined samples out of quarantine,
  while the human Owner admin restore path keeps working;
- YOLO label parsing rejects NaN/Inf/out-of-range/oversized input without leaking
  `OverflowError`, and annotation payloads that are falsy non-lists return 400
  instead of silently clearing annotations;
- release deletion blocks `building` reservations, locks the row, and only
  unlinks the archive after a successful commit;
- release archives use a release-id-unique on-disk path, and a failed build only
  removes its own archive;
- legacy import keeps disk/image hashing off the event loop without leaking the
  AsyncSession across threads.
"""

from __future__ import annotations

import io
import json
from pathlib import Path
import threading

from PIL import Image
import pytest
from sqlalchemy import select

from app.db.models import DatasetRelease, RawSample
from app.services import dataset_export as ds_export
from app.services import dataset_legacy as ds_legacy
from app.services.dataset.mutations import submit_annotation
from app.services.dataset_curation import find_sample_duplicates
from app.services.dataset_export import build_dataset_release, delete_dataset_release
from app.services.dataset_legacy import import_legacy_datasets
from app.services.imaging import MAX_YOLO_TXT_LINES, parse_yolo_txt


def _png_bytes(
    color: tuple[int, int, int] = (30, 130, 210), size: tuple[int, int] = (32, 32)
) -> bytes:
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


async def _mcp_call(
    client, token: str, method: str, params: dict | None = None, req_id: int = 1
):
    return await client.post(
        "/mcp",
        headers={"Authorization": f"Bearer {token}"},
        json={"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}},
    )


async def _sync_samples(
    client, settings, owner, *, colors: list[tuple[int, int, int]]
) -> list[str]:
    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True, exist_ok=True)
    for i, color in enumerate(colors):
        (
            sdir / f"20261214-1800{i:02d}_v0.2.6-beta.5_aabbccddeeff_{i:012d}.png"
        ).write_bytes(_png_bytes(color))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    return [
        it["id"]
        for it in (await client.get("/api/samples", cookies=owner)).json()["items"]
    ]


async def _seed_dataset(
    client,
    settings,
    cookie_for,
    ds_id: str,
    *,
    task_type: str = "yolo",
    approve: bool = False,
) -> dict:
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")
    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True, exist_ok=True)
    (
        sdir
        / f"20261214-190000_v0.2.6-beta.5_aabbccddeeff_{abs(hash(ds_id)) % 10**12:012d}.png"
    ).write_bytes(_png_bytes((45, 150, 90)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]

    await client.post(
        "/api/datasets",
        json={
            "id": ds_id,
            "name": ds_id,
            "task_type": task_type,
            "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
        },
        cookies=l3,
    )
    await client.post(
        "/api/samples/promote",
        json={"dataset_id": ds_id, "sample_tokens": [tok], "split": "train"},
        cookies=l3,
    )
    item = (await client.get(f"/api/datasets/{ds_id}/items", cookies=l3)).json()[
        "items"
    ][0]
    if approve:
        body = (
            {
                "boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.3, "h": 0.3}],
                "auto_approve": True,
            }
            if task_type == "yolo"
            else {
                "polygons": [
                    {
                        "cls": 0,
                        "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]],
                    }
                ],
                "auto_approve": True,
            }
        )
        await client.post(
            f"/api/datasets/items/{item['id']}/annotations", json=body, cookies=l3
        )
    return {"item": item, "token": tok, "l3": l3, "owner": owner}


# --------------------------------------------------------------------------- #
# Item 6a - quarantine samples never leak through include_duplicates
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_duplicate_hints_exclude_quarantine_on_include_duplicates_path(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    tokens = await _sync_samples(
        client, settings, owner, colors=[(10, 20, 30), (10, 20, 30), (10, 20, 30)]
    )
    assert len(tokens) == 3
    quarantined = tokens[0]
    assert (
        await client.post(
            f"/api/samples/{quarantined}/triage",
            json={"status": "quarantine"},
            cookies=l3,
        )
    ).status_code == 200

    # Service-level: exact/near duplicate clusters must contain only the two
    # non-quarantined samples, never the quarantined one.
    async with test_env["app"].state.session_factory() as db:
        dups = await find_sample_duplicates(db, max_hamming=4, limit=20)
    groups = dups["exact_duplicate_groups"] + dups["near_duplicate_groups"]
    assert groups
    exposed = {s["id"] for g in groups for s in g["samples"]}
    assert quarantined not in exposed
    assert (
        len([g for g in dups["exact_duplicate_groups"] if len(g["samples"]) == 2]) == 1
    )

    # The MCP `curation_next_batch(include_duplicates=True)` path must not expose
    # it either (handler merges this exact result into the AI response).
    tok_l3 = (
        await client.post(
            "/api/mcp/tokens",
            json={"label": "L3 dup probe", "allow_annotate": True},
            cookies=l3,
        )
    ).json()["token"]["token"]
    r_cq = (
        await _mcp_call(
            client,
            tok_l3,
            "tools/call",
            {
                "name": "curation_next_batch",
                "arguments": {"include_duplicates": True, "limit": 36},
            },
        )
    ).json()
    data = json.loads(r_cq["result"]["content"][0]["text"])
    item_tokens = {it["id"] for it in data["items"]}
    dup_tokens = {
        s["id"]
        for key in ("exact_duplicate_groups", "near_duplicate_groups")
        for g in data["duplicates"][key]
        for s in g["samples"]
    }
    assert quarantined not in item_tokens
    assert quarantined not in dup_tokens


# --------------------------------------------------------------------------- #
# Item 6b - Owner MCP token may not restore quarantine; human Owner may
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_owner_mcp_token_cannot_restore_quarantine_but_human_owner_can(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    tokens = await _sync_samples(client, settings, owner, colors=[(200, 10, 10)])
    token = tokens[0]
    assert (
        await client.post(
            f"/api/samples/{token}/triage",
            json={"status": "quarantine", "note": "uid"},
            cookies=l3,
        )
    ).status_code == 200

    owner_mcp = (
        await client.post(
            "/api/mcp/tokens",
            json={"label": "Owner AI", "allow_annotate": True},
            cookies=owner,
        )
    ).json()["token"]["token"]
    r_tri = (
        await _mcp_call(
            client,
            owner_mcp,
            "tools/call",
            {
                "name": "curation_triage",
                "arguments": {"items": [{"sample_token": token, "status": "keep"}]},
            },
        )
    ).json()
    assert r_tri["result"]["isError"] is True
    body = json.loads(r_tri["result"]["content"][0]["text"])
    assert body["results"][0]["error"] == "quarantine_owner_only"
    async with test_env["app"].state.session_factory() as db:
        row = (
            await db.execute(select(RawSample).where(RawSample.token == token))
        ).scalar_one()
        assert row.triage_status == "quarantine"
        assert row.triage_source == "human"

    # Human Owner through the admin console is still the only restore path.
    r_owner = await client.post(
        "/api/admin/curation/quarantine",
        json={"action": "restore", "token": token, "restore_status": "keep"},
        cookies=owner,
    )
    assert r_owner.status_code == 200
    async with test_env["app"].state.session_factory() as db:
        row = (
            await db.execute(select(RawSample).where(RawSample.token == token))
        ).scalar_one()
        assert row.triage_status == "keep"


# --------------------------------------------------------------------------- #
# Item 7a - YOLO parser hardening
# --------------------------------------------------------------------------- #
def test_parse_yolo_txt_rejects_non_finite_and_out_of_range_values():
    assert parse_yolo_txt("0 0.5 0.5 0.2 0.2\n") == [
        {"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}
    ]
    # Numeric-format tolerance that stays integral.
    assert parse_yolo_txt("+01 5e-1 .5 1.0 1\n")[0]["cls"] == 1

    for bad in ("inf", "nan", "Inf", "NaN", "-inf", "infinity"):
        with pytest.raises(ValueError):
            parse_yolo_txt(f"0 {bad} 0.5 0.2 0.2\n")
        with pytest.raises(ValueError):
            parse_yolo_txt(f"{bad} 0.5 0.5 0.2 0.2\n")
    with pytest.raises(ValueError):
        parse_yolo_txt("0 1.5 0.5 0.2 0.2\n")
    with pytest.raises(ValueError):
        parse_yolo_txt("0 0.5 0.5 0 0.2\n")
    with pytest.raises(ValueError):
        parse_yolo_txt("0 0.5 0.5 0.2\n")
    with pytest.raises(ValueError):
        parse_yolo_txt(123)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        parse_yolo_txt(
            "0 0.5 0.5 0.2 0.2\n" + "0 0.5 0.5 0.2 0.2\n" * MAX_YOLO_TXT_LINES
        )


# --------------------------------------------------------------------------- #
# Item 7b - falsy non-list boxes/polygons must be a 400, not "clear all"
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_falsy_non_list_annotation_payload_returns_400(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    ctx = await _seed_dataset(
        client, settings, cookie_for, "payload_ds", task_type="yolo", approve=False
    )
    item = ctx["item"]

    async with test_env["app"].state.session_factory() as db:
        for bad in ("", {}, 0, False, "not-a-list"):
            code, payload = await submit_annotation(
                db,
                settings,
                item_id=int(item["id"]),
                actor="alice_maint",
                actor_tier="maintainer",
                boxes=bad,  # type: ignore[arg-type]
            )
            assert code == 400, (bad, payload)
            assert payload["error"] == "invalid_annotation: boxes must be a list"
            await db.rollback()

        for bad in ("", {}, 0, False):
            code, payload = await submit_annotation(
                db,
                settings,
                item_id=int(item["id"]),
                actor="alice_maint",
                actor_tier="maintainer",
                polygons=bad,  # type: ignore[arg-type]
            )
            assert code == 400, (bad, payload)
            assert payload["error"] == "invalid_annotation: polygons must be a list"
            await db.rollback()

    # Nothing was written by any rejected request.
    async with test_env["app"].state.session_factory() as db:
        from app.db.models import Annotation

        count = (
            (
                await db.execute(
                    select(Annotation).where(Annotation.item_id == int(item["id"]))
                )
            )
            .scalars()
            .all()
        )
        assert count == []


# --------------------------------------------------------------------------- #
# Item 8a - delete release: building guard + unlink only after commit
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_delete_release_blocks_building_and_unlinks_after_commit(
    test_env, monkeypatch
):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    ctx = await _seed_dataset(client, settings, cookie_for, "del_rel_ds", approve=True)
    l3 = ctx["l3"]

    r_build = await client.post(
        "/api/datasets/del_rel_ds/releases", json={"version_tag": "v1"}, cookies=l3
    )
    assert r_build.status_code == 201
    release = r_build.json()["release"]
    archives = settings.datasets_dir / "archives"
    zips = sorted(archives.glob("del_rel_ds-v1-*.zip"))
    assert len(zips) == 1 and zips[0].is_file()

    # A `building` reservation is in flight: deletion must fail closed and leave
    # both the row and any archive untouched.
    async with test_env["app"].state.session_factory() as db:
        building = DatasetRelease(
            dataset_id="del_rel_ds",
            version_tag="v2",
            item_count=0,
            split_counts={},
            zip_filename="del_rel_ds-v2.zip",
            zip_rel_path="archives/del_rel_ds-v2-999.zip",
            zip_sha256="",
            zip_size_bytes=0,
            status="building",
            created_by="other",
        )
        db.add(building)
        await db.commit()
        building_id = int(building.id)
    building_file = archives / "del_rel_ds-v2-999.zip"
    building_file.write_bytes(b"BUILDING")
    r_del_building = await client.delete(
        f"/api/datasets/del_rel_ds/releases/{building_id}", cookies=l3
    )
    assert r_del_building.status_code == 409
    assert r_del_building.json()["error"] == "release_build_in_progress"
    assert building_file.read_bytes() == b"BUILDING"

    # If the DB delete/audit fails, the published archive must survive.
    async def _boom_audit(*args, **kwargs):
        raise RuntimeError("db write failed")

    monkeypatch.setattr(ds_export, "record_audit", _boom_audit)
    async with test_env["app"].state.session_factory() as db:
        with pytest.raises(RuntimeError):
            await delete_dataset_release(
                db,
                settings,
                dataset_id="del_rel_ds",
                release_id=int(release["id"]),
                actor="alice_maint",
                actor_tier="maintainer",
            )
        await db.rollback()
    assert zips[0].is_file()
    async with test_env["app"].state.session_factory() as db:
        still = await db.get(DatasetRelease, int(release["id"]))
        assert still is not None
    monkeypatch.undo()

    # Successful delete: row and audit commit first, then the archive is removed.
    r_del = await client.delete(
        f"/api/datasets/del_rel_ds/releases/{release['id']}", cookies=l3
    )
    assert r_del.status_code == 200
    assert not zips[0].exists()
    async with test_env["app"].state.session_factory() as db:
        assert await db.get(DatasetRelease, int(release["id"])) is None

    # The building row/file were never touched by the ready release delete.
    async with test_env["app"].state.session_factory() as db:
        assert await db.get(DatasetRelease, building_id) is not None
    assert building_file.read_bytes() == b"BUILDING"


# --------------------------------------------------------------------------- #
# Item 8b - release-id-unique ZIP path and failure cleanup
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_release_zip_path_is_release_unique_and_failure_keeps_others(
    test_env, monkeypatch
):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    ctx = await _seed_dataset(client, settings, cookie_for, "uniq_rel_ds", approve=True)
    l3 = ctx["l3"]
    archives = settings.datasets_dir / "archives"

    captured: dict[str, object] = {}
    other_path = archives / "uniq_rel_ds-v1-999.zip"

    async def _write_then_fail_final_commit(*args, **kwargs):
        async with test_env["app"].state.session_factory() as db:
            row = (
                (
                    await db.execute(
                        select(DatasetRelease).where(
                            DatasetRelease.dataset_id == "uniq_rel_ds",
                            DatasetRelease.status == "building",
                        )
                    )
                )
                .scalars()
                .first()
            )
            captured["zip_rel_path"] = row.zip_rel_path
            captured["rel_id"] = int(row.id)
        # Another builder's archive (a distinct release id) must never be touched
        # by this build's failure cleanup.
        other_path.write_bytes(b"OTHER-BUILD")
        return await real_write(*args, **kwargs)

    real_write = ds_export._write_dataset_archive_file

    async def _boom_audit(*args, **kwargs):
        raise RuntimeError("final commit failed")

    monkeypatch.setattr(
        ds_export, "_write_dataset_archive_file", _write_then_fail_final_commit
    )
    monkeypatch.setattr(ds_export, "record_audit", _boom_audit)
    async with test_env["app"].state.session_factory() as db:
        with pytest.raises(RuntimeError):
            await build_dataset_release(
                db,
                settings,
                dataset_id="uniq_rel_ds",
                version_tag="v1",
                actor="alice_maint",
                actor_tier="maintainer",
            )
        await db.rollback()

    assert str(captured["zip_rel_path"]).endswith(f"-{captured['rel_id']}.zip")
    assert str(captured["zip_rel_path"]).startswith("archives/uniq_rel_ds-v1-")
    own = settings.datasets_dir / str(captured["zip_rel_path"])
    assert not own.exists(), "failed build must clean up its own archive"
    assert other_path.read_bytes() == b"OTHER-BUILD"
    async with test_env["app"].state.session_factory() as db:
        rows = (
            (
                await db.execute(
                    select(DatasetRelease).where(
                        DatasetRelease.dataset_id == "uniq_rel_ds"
                    )
                )
            )
            .scalars()
            .all()
        )
        assert rows == []


# --------------------------------------------------------------------------- #
# Item 9 - legacy import runs disk/decode/hash work in worker threads
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_legacy_import_offloads_disk_work_and_survives_bad_labels(
    test_env, monkeypatch
):
    settings = test_env["settings"]
    root = Path(settings.datasets_dir)
    img_dir = root / "legacy_offload" / "images" / "train"
    lbl_dir = root / "legacy_offload" / "labels" / "train"
    arch_dir = root / "archives"
    for d in (img_dir, lbl_dir, arch_dir):
        d.mkdir(parents=True, exist_ok=True)
    (img_dir / "frame1.png").write_bytes(_png_bytes((1, 2, 3)))
    (img_dir / "frame2.png").write_bytes(_png_bytes((4, 5, 6)))
    (lbl_dir / "frame1.txt").write_text("0 0.5 0.5 0.2 0.2\n", encoding="utf-8")
    # Strict parser rejects this; one corrupt label must not abort migration.
    (lbl_dir / "frame2.txt").write_text("0 inf 0.5 0.2 0.2\n", encoding="utf-8")
    (arch_dir / "legacy_offload.zip").write_bytes(b"PK\x03\x04legacy")
    (root / "manifest.json").write_text(
        json.dumps(
            {
                "datasets": [
                    {
                        "id": "legacy_offload",
                        "name": "Legacy Offload",
                        "task_type": "yolo",
                        "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
                        "zip_filename": "legacy_offload.zip",
                        "total_items": 2,
                        "splits": {"train": 2},
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    main_thread = threading.main_thread().name
    probe_threads: list[str] = []
    manifest_threads: list[str] = []
    scan_threads: list[str] = []
    archive_threads: list[str] = []
    real_probe = ds_legacy._probe_legacy_item
    real_manifest = ds_legacy._read_legacy_manifest
    real_scan = ds_legacy._scan_legacy_images
    real_archive = ds_legacy._probe_legacy_archive

    def _spy_manifest(path):
        manifest_threads.append(threading.current_thread().name)
        return real_manifest(path)

    def _spy_scan(*args, **kwargs):
        scan_threads.append(threading.current_thread().name)
        return real_scan(*args, **kwargs)

    def _spy_probe(*args, **kwargs):
        probe_threads.append(threading.current_thread().name)
        return real_probe(*args, **kwargs)

    def _spy_archive(*args, **kwargs):
        archive_threads.append(threading.current_thread().name)
        return real_archive(*args, **kwargs)

    monkeypatch.setattr(ds_legacy, "_read_legacy_manifest", _spy_manifest)
    monkeypatch.setattr(ds_legacy, "_scan_legacy_images", _spy_scan)
    monkeypatch.setattr(ds_legacy, "_probe_legacy_item", _spy_probe)
    monkeypatch.setattr(ds_legacy, "_probe_legacy_archive", _spy_archive)

    async with test_env["app"].state.session_factory() as db:
        res = await import_legacy_datasets(db, settings, actor="owner")
    assert res["datasets"] == 1 and res["items"] == 2
    assert manifest_threads and all(name != main_thread for name in manifest_threads)
    assert scan_threads and all(name != main_thread for name in scan_threads)
    assert len(probe_threads) == 2 and all(
        name != main_thread for name in probe_threads
    )
    assert archive_threads and all(name != main_thread for name in archive_threads)

    async with test_env["app"].state.session_factory() as db:
        from app.db.models import Annotation, DatasetItem

        items = (
            (
                await db.execute(
                    select(DatasetItem).where(
                        DatasetItem.dataset_id == "legacy_offload"
                    )
                )
            )
            .scalars()
            .all()
        )
        assert len(items) == 2
        anns = (
            (
                await db.execute(
                    select(Annotation).where(
                        Annotation.item_id.in_([it.id for it in items])
                    )
                )
            )
            .scalars()
            .all()
        )
        by_item = {a.item_id: a for a in anns}
        assert by_item[items[0].id].boxes or by_item[items[1].id].boxes
        assert any(a.boxes == [] for a in anns)  # corrupt label imported without boxes
        rel = (
            await db.execute(
                select(DatasetRelease).where(
                    DatasetRelease.dataset_id == "legacy_offload"
                )
            )
        ).scalar_one()
        assert rel.status == "ready" and rel.zip_filename == "legacy_offload.zip"
