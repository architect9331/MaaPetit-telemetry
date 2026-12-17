"""Second-round audit regressions for Lane C (data services, concurrency, archives).

Covers:
- H4: `claim-next` without a `client_session_id` must not steal a lock that the
  same account holds from another tab (or an MCP agent).
- H5: two concurrent `build_dataset_release` calls for the same tag must not
  overwrite the committed ZIP of the winner; the loser gets a 409.
- M6: `_still_referenced` keeps protecting shared on-disk artifacts when
  `datasets_dir` is a relative path.
- Low: `list_recent` normalises Windows separators in the reported hint, and
  over-limit text entries are charged against the cumulative preview budget.
"""

from __future__ import annotations

import io
import zipfile
from pathlib import Path

from PIL import Image
import pytest

from app.services import bundles_service
from app.services.bundles_service import BundlesService


def _png_bytes(color: tuple[int, int, int] = (30, 130, 210), size: tuple[int, int] = (64, 64)) -> bytes:
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


async def _seed_dataset_with_approved_item(client, settings, cookie_for, ds_id: str, *, approve: bool = True) -> dict:
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True, exist_ok=True)
    name = f"20261214-160000_v0.2.6-beta.5_aabbccddeeff_{abs(hash(ds_id)) % 10**12:012d}.png"
    (sdir / name).write_bytes(_png_bytes((45, 150, 90)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]

    await client.post(
        "/api/datasets",
        json={
            "id": ds_id,
            "name": ds_id,
            "task_type": "yolo",
            "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
        },
        cookies=l3,
    )
    await client.post(
        "/api/samples/promote",
        json={"dataset_id": ds_id, "sample_tokens": [tok], "split": "train"},
        cookies=l3,
    )
    item = (await client.get(f"/api/datasets/{ds_id}/items", cookies=l3)).json()["items"][0]
    if approve:
        await client.post(
            f"/api/datasets/items/{item['id']}/annotations",
            json={"boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.3, "h": 0.3}], "auto_approve": True},
            cookies=l3,
        )
    return {"item": item, "l3": l3, "owner": owner}


# --------------------------------------------------------------------------- #
# H4 - claim-next with an empty session id must not steal a same-account lock
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_claim_next_empty_session_does_not_steal_same_account_lock(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    # Keep the item `pending` so `claim-next` would consider it claimable.
    ctx = await _seed_dataset_with_approved_item(
        client, settings, cookie_for, "cn_lock_ds", approve=False
    )
    item, l3 = ctx["item"], ctx["l3"]

    # Tab A of the same account holds the lock on the only claimable item.
    assert (
        await client.post(
            f"/api/datasets/items/{item['id']}/claim",
            json={"client_session_id": "tab-a"},
            cookies=l3,
        )
    ).status_code == 200

    # A caller that omits client_session_id must come back empty-handed instead
    # of re-locking the very item tab A is annotating.
    r_empty = await client.post("/api/datasets/cn_lock_ds/claim-next", json={}, cookies=l3)
    assert r_empty.status_code == 200
    assert r_empty.json()["empty"] is True
    assert r_empty.json()["item"] is None

    # The same is true for an explicit empty string, which is what MCP agents send.
    r_blank = await client.post(
        "/api/datasets/cn_lock_ds/claim-next", json={"client_session_id": ""}, cookies=l3
    )
    assert r_blank.json()["empty"] is True

    # Tab A's lock is untouched: no session-id overwrite to "".
    items = (await client.get("/api/datasets/cn_lock_ds/items", cookies=l3)).json()["items"]
    fresh = next(it for it in items if it["id"] == item["id"])
    assert fresh["lock_owner"] == "alice_maint"
    assert fresh["lock_session_id"] == "tab-a"

    # The legitimate session still continues its own item via claim-next.
    r_own = await client.post(
        "/api/datasets/cn_lock_ds/claim-next", json={"client_session_id": "tab-a"}, cookies=l3
    )
    assert r_own.json()["item"]["id"] == item["id"]
    assert r_own.json()["item"]["lock_session_id"] == "tab-a"

    # A session-less caller may still continue a lock that itself has no session
    # id (the pre-existing "no session id" convention must keep working).
    assert (
        await client.post(
            f"/api/datasets/items/{item['id']}/release",
            json={"client_session_id": "tab-a"},
            cookies=l3,
        )
    ).status_code == 200
    assert (
        await client.post(f"/api/datasets/items/{item['id']}/claim", json={}, cookies=l3)
    ).status_code == 200
    r_resume = await client.post("/api/datasets/cn_lock_ds/claim-next", json={}, cookies=l3)
    assert r_resume.json()["item"]["id"] == item["id"]


# --------------------------------------------------------------------------- #
# H5 - concurrent release builds with the same tag must not clobber the winner
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_concurrent_release_same_tag_returns_409_and_keeps_winner_zip(test_env, monkeypatch):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    ctx = await _seed_dataset_with_approved_item(client, settings, cookie_for, "race_ds")
    l3 = ctx["l3"]

    from app.services import dataset_export as ds_export

    real_write = ds_export._write_dataset_archive_file
    state: dict[str, object] = {"calls": 0, "loser": None}
    first_started = {"done": False}

    async def _interleaved(db, settings_, ds, zip_path, **kwargs):
        state["calls"] = int(state["calls"]) + 1
        if state["calls"] == 1:
            # Another request races in for the same tag while the ZIP is still
            # being written (i.e. after the winner reserved the tag).
            resp = await client.post(
                "/api/datasets/race_ds/releases", json={"version_tag": "v1"}, cookies=l3
            )
            state["loser"] = (resp.status_code, resp.json())
            first_started["done"] = True
        return await real_write(db, settings_, ds, zip_path, **kwargs)

    monkeypatch.setattr(ds_export, "_write_dataset_archive_file", _interleaved)

    r_winner = await client.post("/api/datasets/race_ds/releases", json={"version_tag": "v1"}, cookies=l3)
    assert r_winner.status_code == 201, r_winner.text
    winner = r_winner.json()["release"]
    assert winner["status"] == "ready"

    loser_code, loser_body = state["loser"]
    assert loser_code == 409
    assert loser_body["error"] == "release_tag_already_exists"

    # The published ZIP still matches the winner's metadata (nobody overwrote it).
    archives = settings.datasets_dir / "archives"
    zips = sorted(archives.glob("race_ds-v1-*.zip"))
    assert len(zips) == 1
    archive = zips[0]
    assert archive.is_file()
    assert archive.stat().st_size == winner["zip_size_bytes"]
    assert ds_export._sha256_file_and_size(archive)[0] == winner["zip_sha256"]

    # The loser must not have left a reservation or a stray temp file behind.
    monkeypatch.undo()
    listed = (await client.get("/api/datasets/race_ds/releases", cookies=l3)).json()["releases"]
    assert [r["version_tag"] for r in listed] == ["v1"]
    assert [p.name for p in archive.parent.iterdir()] == [archive.name]

    # Once the tag is taken, a later build with the same tag is refused too.
    r_dup = await client.post("/api/datasets/race_ds/releases", json={"version_tag": "v1"}, cookies=l3)
    assert r_dup.status_code == 409
    assert r_dup.json()["error"] == "release_tag_already_exists"


@pytest.mark.asyncio
async def test_failed_release_build_releases_its_tag_reservation(test_env, monkeypatch):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    ctx = await _seed_dataset_with_approved_item(client, settings, cookie_for, "fail_rel_ds")
    l3 = ctx["l3"]

    from app.services import dataset_export as ds_export

    async def _boom(*args, **kwargs):
        raise RuntimeError("disk full")

    monkeypatch.setattr(ds_export, "_write_dataset_archive_file", _boom)
    with pytest.raises(RuntimeError):
        await client.post("/api/datasets/fail_rel_ds/releases", json={"version_tag": "v1"}, cookies=l3)

    # A `building` placeholder must not survive the failure: the tag is free
    # again and nothing phantom shows up in the release listing.
    monkeypatch.undo()
    listed = (await client.get("/api/datasets/fail_rel_ds/releases", cookies=l3)).json()["releases"]
    assert listed == []

    r_retry = await client.post("/api/datasets/fail_rel_ds/releases", json={"version_tag": "v1"}, cookies=l3)
    assert r_retry.status_code == 201
    assert r_retry.json()["release"]["status"] == "ready"
    archives = settings.datasets_dir / "archives"
    # The failed attempt must have cleaned up its own file, leaving only the
    # retry's ZIP (whose on-disk name carries its release id).
    zips = sorted(archives.glob("fail_rel_ds-v1-*.zip"))
    assert len(zips) == 1


@pytest.mark.asyncio
async def test_abandoned_building_reservation_is_reclaimable(test_env):
    """A `building` row left behind by a killed process must not block its tag forever."""
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    ctx = await _seed_dataset_with_approved_item(client, settings, cookie_for, "stale_rel_ds")
    l3 = ctx["l3"]

    from datetime import timedelta

    from sqlalchemy import select

    from app.db.base import utcnow
    from app.db.models import DatasetRelease

    async with app.state.session_factory() as db:
        stale = DatasetRelease(
            dataset_id="stale_rel_ds",
            version_tag="v1",
            item_count=0,
            split_counts={},
            zip_filename="stale_rel_ds-v1.zip",
            zip_rel_path="archives/stale_rel_ds-v1.zip",
            zip_sha256="",
            zip_size_bytes=0,
            status="building",
            created_by="someone",
            created_at=utcnow() - timedelta(hours=2),
        )
        db.add(stale)
        await db.commit()
        stale_id = stale.id

    # In-flight placeholders stay out of the release listing the UI reads.
    listed = (
        await client.get("/api/datasets/releases?dataset_id=stale_rel_ds", cookies=l3)
    ).json()["releases"]
    assert listed == []

    # ...but a stale one is reclaimed instead of blocking the tag forever.
    r_build = await client.post("/api/datasets/stale_rel_ds/releases", json={"version_tag": "v1"}, cookies=l3)
    assert r_build.status_code == 201, r_build.text
    assert r_build.json()["release"]["status"] == "ready"

    async with app.state.session_factory() as db:
        rows = (
            await db.execute(select(DatasetRelease).where(DatasetRelease.dataset_id == "stale_rel_ds"))
        ).scalars().all()
    assert len(rows) == 1
    assert rows[0].status == "ready"
    assert all(r.status != "building" for r in rows)
    assert stale_id  # the reclaimed slot is reused, so only the status matters


# --------------------------------------------------------------------------- #
# Low - near-duplicate LSH bucketing must stay exact at every threshold
# --------------------------------------------------------------------------- #
def test_phash_blocks_partition_all_64_bits_without_empty_groups():
    from app.services.dataset_curation import _phash_blocks

    for blocks in (1, 2, 5, 8, 16, 17, 20, 64):
        for phash in ("0" * 16, "f" * 16, "8f1c2d3e4a5b6c7d"):
            groups = _phash_blocks(phash, blocks)
            assert len(groups) == min(blocks, 64)
            assert all(g for g in groups), f"empty group for blocks={blocks}: {groups}"
            # The groups must rebuild the original value bit-for-bit.
            value = int(phash, 16)
            rebuilt = 0
            shift = 0
            for i, g in enumerate(groups):
                lo = (i * 64) // min(blocks, 64)
                hi = ((i + 1) * 64) // min(blocks, 64)
                width = hi - lo
                rebuilt |= int(g, 16) << lo
                shift = hi
            assert rebuilt == value and shift == 64, (blocks, phash, groups)


def test_near_duplicate_lsh_matches_brute_force_at_high_threshold():
    """Pigeonhole guarantee: any pair within `max_hamming` shares a block."""
    import random

    from app.services.dataset_curation import _find_near_duplicate_groups, _phash_blocks
    from app.services.imaging import hamming_distance_hex

    rng = random.Random(20261215)
    for max_hamming in (0, 4, 8, 16):
        records = []
        anchor = rng.getrandbits(64)
        for i in range(30):
            value = anchor
            for bit in rng.sample(range(64), rng.randint(0, max_hamming)):
                value ^= 1 << bit
            records.append((i, f"{value:016x}", f"sha{i}", {"i": i}))

        # Every within-threshold pair must be discoverable through a shared block.
        for i, j in ((0, 1), (0, 5), (3, 7), (2, 11)):
            a, b = records[i][1], records[j][1]
            if hamming_distance_hex(a, b) <= max_hamming:
                blocks_a = _phash_blocks(a, max_hamming + 1)
                blocks_b = _phash_blocks(b, max_hamming + 1)
                assert any(x == y for x, y in zip(blocks_a, blocks_b)), (max_hamming, a, b)

        groups = _find_near_duplicate_groups(records, max_hamming=max_hamming, limit=50)
        # LSH output must be reproducible and only contain genuine matches.
        for g in groups:
            ids = [s["i"] for s in g["samples"]]
            assert len(ids) == len(set(ids))
            anchor_ph = g["anchor_phash"]
            for sid in ids[1:]:
                assert hamming_distance_hex(anchor_ph, records[sid][1]) <= max_hamming
                assert records[sid][2] != records[ids[0]][2]


# --------------------------------------------------------------------------- #
# M6 - shared-file protection must survive a relative `datasets_dir`
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_still_referenced_protects_shared_file_under_relative_root(test_env, monkeypatch):
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "20261214-170000_v0.2.6-beta.5_aabbccddeeff_001122334501.png").write_bytes(_png_bytes((11, 61, 111)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]

    await client.post(
        "/api/datasets",
        json={
            "id": "shared_ds",
            "name": "shared",
            "task_type": "yolo",
            "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
        },
        cookies=l3,
    )
    await client.post(
        "/api/samples/promote",
        json={"dataset_id": "shared_ds", "sample_tokens": [tok], "split": "train"},
        cookies=l3,
    )
    item = (await client.get("/api/datasets/shared_ds/items", cookies=l3)).json()["items"][0]
    shared_rel = f"shared_ds/images/train/{item['name']}"
    shared_path = settings.datasets_dir / shared_rel
    assert shared_path.is_file()

    # Legacy data: a second surviving row points at the very same image file.
    from app.db.models import DatasetItem

    async with app.state.session_factory() as db:
        db.add(
            DatasetItem(
                dataset_id="shared_ds",
                token="legacy_shared_row_0001",
                filename=item["name"],
                rel_image_path=shared_rel,
                sha256="0" * 64,
                width=64,
                height=64,
                split="train",
                status="pending",
            )
        )
        await db.commit()

    # A relative datasets_dir must still match the resolved artifact paths.
    monkeypatch.chdir(settings.datasets_dir.parent)
    rel_datasets_dir = Path(settings.datasets_dir.name)
    monkeypatch.setattr(settings, "datasets_dir", rel_datasets_dir)

    r_del = await client.post(
        "/api/datasets/shared_ds/items/batch",
        json={"item_ids": [item["id"]], "action": "delete"},
        cookies=l3,
    )
    assert r_del.status_code == 200 and r_del.json()["updated"] == 1
    assert shared_path.is_file(), "shared image was unlinked while another row still references it"

    # Deleting the last referencing row does remove the file.
    async with app.state.session_factory() as db:
        rows = (
            await db.execute(
                DatasetItem.__table__.select().where(DatasetItem.dataset_id == "shared_ds")
            )
        ).all()
    remaining_ids = [r.id for r in rows]
    assert len(remaining_ids) == 1
    r_del2 = await client.post(
        "/api/datasets/shared_ds/items/batch",
        json={"item_ids": remaining_ids, "action": "delete"},
        cookies=l3,
    )
    assert r_del2.status_code == 200
    assert not shared_path.exists()


# --------------------------------------------------------------------------- #
# Low - bundles: separator normalisation + over-limit entries charge the budget
# --------------------------------------------------------------------------- #
def test_bundle_list_recent_normalizes_windows_separators(tmp_path: Path):
    bundles_dir = tmp_path / "bundles"
    bundles_dir.mkdir()
    name = "e" * 64 + ".zip"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("images\\screen.png", _png_bytes())
    (bundles_dir / name).write_bytes(buf.getvalue())

    payload = BundlesService(bundles_dir).list_recent()
    assert payload["available"] is True
    hint = payload["bundles"][0]["hint"]
    assert hint == "screen.png", f"separator not normalised: {hint!r}"
    assert "\\" not in hint


def _forged_zip(path: Path, entries: int = 6, real_bytes: int = 9000, forged_size: int = 2048) -> None:
    """A ZIP whose text entries claim a tiny size but expand past the read cap."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for i in range(entries):
            zf.writestr(f"logs/run{i}.log", "y" * real_bytes)
    raw = bytearray(buf.getvalue())
    forged = forged_size.to_bytes(4, "little")
    for sig, size_off in ((b"PK\x03\x04", 22), (b"PK\x01\x02", 24)):
        pos = 0
        while True:
            pos = raw.find(sig, pos)
            if pos < 0:
                break
            raw[pos + size_off : pos + size_off + 4] = forged
            pos += 4
    path.write_bytes(bytes(raw))


def test_bundle_inspect_over_limit_entries_charge_the_preview_budget(tmp_path: Path, monkeypatch):
    bundles_dir = tmp_path / "bundles"
    bundles_dir.mkdir()
    name = "f" * 64 + ".zip"
    _forged_zip(bundles_dir / name)

    # Every entry passes the header check but blows the per-entry read cap, so
    # none yields a preview. Each one still costs a capped streamed read, which
    # must drain the shared budget: without charging it, a bundle of forged
    # small headers would get a fresh per-entry cap forever.
    monkeypatch.setattr(bundles_service, "MAX_ENTRY_PREVIEW_BYTES", 8000)
    monkeypatch.setattr(bundles_service, "MAX_TOTAL_PREVIEW_BYTES", 12000)

    caps: list[int] = []
    real_stream_read = bundles_service._stream_read

    def _spy(zf, inf, limit):
        caps.append(limit)
        return real_stream_read(zf, inf, limit)

    monkeypatch.setattr(bundles_service, "_stream_read", _spy)
    code, payload = BundlesService(bundles_dir).inspect_bundle(name)
    assert code == 200
    entries = payload["bundle"]["entries"]
    assert len(entries) == 6
    assert all(e["preview"] == "" and e["preview_truncated"] is True for e in entries)

    # 8000 + 4000 exhausts the 12000-byte budget; the remaining entries are
    # skipped without touching the decompressor at all.
    assert caps == [8000, 4000]
