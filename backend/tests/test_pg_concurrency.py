"""Real PostgreSQL 16 concurrency tests for row locking (FOR UPDATE / SKIP LOCKED).

Skipped unless TEST_DATABASE_URL points at PostgreSQL. The database schema must be
migrated with ``alembic upgrade head`` beforehand.
"""

from __future__ import annotations

import asyncio
import os
import secrets

import pytest
from sqlalchemy import func, select

from app.db.models import Annotation, Dataset, DatasetItem

PG_URL = os.environ.get("TEST_DATABASE_URL", "").strip()
pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(
        not PG_URL.lower().startswith("postgresql"),
        reason="TEST_DATABASE_URL not set to a PostgreSQL database",
    ),
]


async def _seed_dataset(test_env, dataset_id: str, n_items: int) -> list[int]:
    app = test_env["app"]
    async with app.state.session_factory() as db:
        db.add(
            Dataset(
                id=dataset_id,
                name=f"Concurrency {dataset_id}",
                task_type="yolo",
                classes=[{"id": 0, "name": "fish", "label": "鱼影"}],
                created_by="architect9331",
            )
        )
        await db.flush()
        items = []
        for i in range(n_items):
            tok = secrets.token_hex(8)
            item = DatasetItem(
                dataset_id=dataset_id,
                token=f"{tok[:16]}",
                filename=f"{i}.png",
                rel_image_path=f"{dataset_id}/images/train/{i}.png",
                sha256=secrets.token_hex(32),
                width=64,
                height=64,
                split="train",
                status="pending",
            )
            db.add(item)
            items.append(item)
        await db.commit()
        return [it.id for it in items]


async def test_pg_claim_next_skips_locked_rows(test_env):
    client = test_env["client"]
    app = test_env["app"]
    cookie_for = test_env["cookie_for"]
    cookies = cookie_for("alice_maint", "maintainer")

    ids = await _seed_dataset(test_env, "pg_skip_locked", 2)
    locked_id, other_id = sorted(ids)

    async with app.state.session_factory() as lock_db:
        row = (
            await lock_db.execute(
                select(DatasetItem).where(DatasetItem.id == locked_id).with_for_update()
            )
        ).scalar_one()
        assert row.id == locked_id

        resp = await asyncio.wait_for(
            client.post(
                "/api/datasets/pg_skip_locked/claim-next",
                json={"client_session_id": "tab-skip"},
                cookies=cookies,
            ),
            timeout=5.0,
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["empty"] is False
        assert body["item"]["id"] == other_id
        await lock_db.rollback()


async def test_pg_concurrent_claim_same_item_for_update(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    cookies = cookie_for("alice_maint", "maintainer")

    [item_id] = await _seed_dataset(test_env, "pg_claim_same", 1)

    async def _claim(i: int):
        return await client.post(
            f"/api/datasets/items/{item_id}/claim",
            json={"client_session_id": f"tab-{i}"},
            cookies=cookies,
        )

    responses = await asyncio.gather(*[_claim(i) for i in range(8)])
    codes = [r.status_code for r in responses]
    assert codes.count(200) == 1
    assert codes.count(409) == 7
    for r in responses:
        if r.status_code == 409:
            assert r.json()["error"] == "item_locked"


async def test_pg_concurrent_submit_base_version_conflict(test_env):
    client = test_env["client"]
    app = test_env["app"]
    cookie_for = test_env["cookie_for"]
    cookies = cookie_for("alice_maint", "maintainer")

    [item_id] = await _seed_dataset(test_env, "pg_submit_cas", 1)

    r_claim = await client.post(
        f"/api/datasets/items/{item_id}/claim",
        json={"client_session_id": "tab-cas"},
        cookies=cookies,
    )
    assert r_claim.status_code == 200

    async def _submit(i: int):
        return await client.post(
            f"/api/datasets/items/{item_id}/annotations",
            json={
                "boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}],
                "base_version": 0,
                "client_session_id": "tab-cas",
                "note": f"writer-{i}",
            },
            cookies=cookies,
        )

    responses = await asyncio.gather(*[_submit(i) for i in range(6)])
    codes = [r.status_code for r in responses]
    assert codes.count(200) == 1
    assert codes.count(409) == 5
    for r in responses:
        if r.status_code == 409:
            assert r.json()["error"] == "version_conflict"

    async with app.state.session_factory() as db:
        ann_count = (
            await db.execute(select(func.count()).select_from(Annotation).where(Annotation.item_id == item_id))
        ).scalar_one()
        item = await db.get(DatasetItem, item_id)
        assert ann_count == 1
        assert item.annotation_version == 1


async def test_pg_concurrent_claim_next_distributes_items(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    cookies = cookie_for("alice_maint", "maintainer")

    await _seed_dataset(test_env, "pg_claim_next", 6)

    async def _claim_next(i: int):
        return await client.post(
            "/api/datasets/pg_claim_next/claim-next",
            json={"client_session_id": f"tab-{i}"},
            cookies=cookies,
        )

    responses = await asyncio.gather(*[_claim_next(i) for i in range(6)])
    assert all(r.status_code == 200 for r in responses)
    claimed = [r.json()["item"]["id"] for r in responses if not r.json()["empty"]]
    assert len(claimed) == 6
    assert len(set(claimed)) == 6


async def test_pg_two_users_concurrently_claim_next_distinct_items(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    cookies_a = cookie_for("alice_maint", "maintainer")
    cookies_b = cookie_for("architect9331", "owner")

    await _seed_dataset(test_env, "pg_two_users_next", 2)

    async def _claim(cookies, sid: str):
        return await client.post(
            "/api/datasets/pg_two_users_next/claim-next",
            json={"client_session_id": sid},
            cookies=cookies,
        )

    responses = await asyncio.gather(
        _claim(cookies_a, "tab-a"),
        _claim(cookies_b, "tab-b"),
    )
    assert all(r.status_code == 200 for r in responses)
    ids = [r.json()["item"]["id"] for r in responses if not r.json()["empty"]]
    assert len(ids) == 2
    assert len(set(ids)) == 2


async def test_pg_two_users_concurrently_claim_same_item(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    cookies_a = cookie_for("alice_maint", "maintainer")
    cookies_b = cookie_for("architect9331", "owner")

    [item_id] = await _seed_dataset(test_env, "pg_two_users_same", 1)

    async def _claim(cookies, sid: str):
        return await client.post(
            f"/api/datasets/items/{item_id}/claim",
            json={"client_session_id": sid},
            cookies=cookies,
        )

    responses = await asyncio.gather(
        _claim(cookies_a, "tab-a"),
        _claim(cookies_b, "tab-b"),
    )
    codes = sorted(r.status_code for r in responses)
    assert codes == [200, 409]
    conflict = next(r for r in responses if r.status_code == 409)
    assert conflict.json()["error"] == "item_locked"
