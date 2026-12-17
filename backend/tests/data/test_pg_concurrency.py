"""Real PostgreSQL 16 concurrency tests for row locking (FOR UPDATE / SKIP LOCKED).

Skipped unless TEST_DATABASE_URL points at PostgreSQL. The database schema must be
migrated with ``alembic upgrade head`` beforehand.
"""

from __future__ import annotations

import asyncio
import os

import pytest
from sqlalchemy import func, select

from app.db.models import Annotation, DatasetItem
from app.services.dataset import mutations as dataset_mutations
from tests.helpers import seed_dataset_items

PG_URL = os.environ.get("TEST_DATABASE_URL", "").strip()
pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(
        not PG_URL.lower().startswith("postgresql"),
        reason="TEST_DATABASE_URL not set to a PostgreSQL database",
    ),
]


async def test_pg_claim_next_skips_locked_rows(test_env):
    client = test_env["client"]
    app = test_env["app"]
    cookie_for = test_env["cookie_for"]
    cookies = cookie_for("alice_maint", "maintainer")

    ids = await seed_dataset_items(test_env, "pg_skip_locked", 2, with_sha256=True)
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

    [item_id] = await seed_dataset_items(test_env, "pg_claim_same", 1, with_sha256=True)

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

    [item_id] = await seed_dataset_items(test_env, "pg_submit_cas", 1, with_sha256=True)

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
                "as_draft": True,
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

    await seed_dataset_items(test_env, "pg_claim_next", 6, with_sha256=True)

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

    await seed_dataset_items(test_env, "pg_two_users_next", 2, with_sha256=True)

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

    [item_id] = await seed_dataset_items(test_env, "pg_two_users_same", 1, with_sha256=True)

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


async def test_pg_claim_next_status_after_id_skips_locked_rows(test_env):
    client = test_env["client"]
    app = test_env["app"]
    cookie_for = test_env["cookie_for"]
    cookies = cookie_for("alice_maint", "maintainer")

    ids = await seed_dataset_items(test_env, "pg_after_status", 3, with_sha256=True)
    first_id, locked_id, third_id = sorted(ids)

    async with app.state.session_factory() as lock_db:
        row = (
            await lock_db.execute(
                select(DatasetItem).where(DatasetItem.id == locked_id).with_for_update()
            )
        ).scalar_one()
        assert row.id == locked_id

        resp = await asyncio.wait_for(
            client.post(
                "/api/datasets/pg_after_status/claim-next",
                json={
                    "client_session_id": "tab-after",
                    "status": "pending",
                    "after_id": first_id,
                },
                cookies=cookies,
            ),
            timeout=5.0,
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["empty"] is False
        assert body["item"]["id"] == third_id
        assert body["item"]["status"] == "pending"
        await lock_db.rollback()

    # Past the end wraps back to the first available item.
    wrapped = await client.post(
        "/api/datasets/pg_after_status/claim-next",
        json={
            "client_session_id": "tab-after-wrap",
            "status": "pending",
            "after_id": third_id,
        },
        cookies=cookies,
    )
    assert wrapped.status_code == 200
    assert wrapped.json()["item"]["id"] == first_id


async def _seed_in_review_item(
    test_env, dataset_id: str, *, status: str = "in_review"
) -> int:
    [item_id] = await seed_dataset_items(
        test_env, dataset_id, 1, with_sha256=True
    )
    app = test_env["app"]
    async with app.state.session_factory() as db:
        item = await db.get(DatasetItem, item_id)
        assert item is not None
        item.status = status
        item.annotation_version = 1
        annotation = Annotation(
            item_id=item.id,
            version=1,
            source="human",
            author="alice_maint",
            boxes=[],
            polygons=[],
        )
        db.add(annotation)
        await db.flush()
        item.current_annotation_id = annotation.id
        await db.commit()
    return item_id


async def test_pg_claim_next_omitted_status_after_id_wrap_skips_locked_rows(
    test_env,
):
    client = test_env["client"]
    app = test_env["app"]
    cookie_for = test_env["cookie_for"]
    cookies = cookie_for("alice_maint", "maintainer")

    pending_a, rejected_a, pending_b, pending_c = await seed_dataset_items(
        test_env,
        "pg_omitted_after",
        statuses=["pending", "rejected", "pending", "pending"],
        with_sha256=True,
    )

    async with app.state.session_factory() as lock_db:
        row = (
            await lock_db.execute(
                select(DatasetItem).where(DatasetItem.id == pending_b).with_for_update()
            )
        ).scalar_one()
        assert row.id == pending_b

        # Omitted status iterates (priority, id). After pending_a the same
        # priority continues at pending_b, but that row is locked: SKIP LOCKED
        # moves to pending_c rather than jumping to the rejected bucket.
        resp = await asyncio.wait_for(
            client.post(
                "/api/datasets/pg_omitted_after/claim-next",
                json={"client_session_id": "tab-omitted-a", "after_id": pending_a},
                cookies=cookies,
            ),
            timeout=5.0,
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["empty"] is False
        assert body["item"]["id"] == pending_c
        assert body["item"]["status"] == "pending"

        # From the queue tail, wrap back to the highest-priority bucket and
        # return the first available rejected row.
        wrapped = await client.post(
            "/api/datasets/pg_omitted_after/claim-next",
            json={"client_session_id": "tab-omitted-b", "after_id": pending_c},
            cookies=cookies,
        )
        assert wrapped.status_code == 200
        wrapped_body = wrapped.json()
        assert wrapped_body["empty"] is False
        assert wrapped_body["item"]["id"] == rejected_a
        assert wrapped_body["item"]["status"] == "rejected"
        await lock_db.rollback()


async def test_pg_concurrent_review_status_conflict_and_lock_precedence(test_env):
    client = test_env["client"]
    maintainer = test_env["cookie_for"]("alice_maint", "maintainer")
    owner = test_env["cookie_for"]("architect9331", "owner")

    race_id = await _seed_in_review_item(test_env, "pg_review_race_ds")

    async def _review(cookies, session_id: str, decision: str):
        return await client.post(
            f"/api/datasets/items/{race_id}/review",
            json={
                "decision": decision,
                "base_version": 1,
                "expected_status": "in_review",
                "client_session_id": session_id,
            },
            cookies=cookies,
        )

    first, second = await asyncio.gather(
        _review(maintainer, "reviewer-tab-m", "approved"),
        _review(owner, "reviewer-tab-o", "rejected"),
    )
    responses = [first, second]
    assert sorted(r.status_code for r in responses) == [200, 409]
    winner = next(r for r in responses if r.status_code == 200)
    loser = next(r for r in responses if r.status_code == 409)
    loser_body = loser.json()
    assert loser_body["ok"] is False
    assert loser_body["error"] == "status_conflict"
    assert loser_body["expected_status"] == "in_review"
    assert loser_body["server_status"] == winner.json()["item"]["status"]
    assert loser_body["server_version"] == 1
    assert loser_body["item"]["id"] == race_id
    assert "base_version" not in loser_body

    # Lock conflict takes precedence over both stale status and stale version
    # preconditions for another user and for a sibling tab of the lock owner.
    lock_id = await _seed_in_review_item(test_env, "pg_review_lock_prec_ds")
    claimed = await client.post(
        f"/api/datasets/items/{lock_id}/claim",
        json={"client_session_id": "holder-tab"},
        cookies=maintainer,
    )
    assert claimed.status_code == 200
    stale: dict[str, object] = {
        "decision": "approved",
        "base_version": 0,
        "expected_status": "pending",
    }

    other_user = await client.post(
        f"/api/datasets/items/{lock_id}/review",
        json={**stale, "client_session_id": "other-owner-tab"},
        cookies=owner,
    )
    assert other_user.status_code == 409
    other_user_body = other_user.json()
    assert other_user_body["error"] == "item_locked"
    assert other_user_body["lock_owner"] == "alice_maint"
    assert other_user_body["same_user_other_tab"] is False
    assert other_user_body["item"]["id"] == lock_id
    assert "status_conflict" not in other_user_body
    assert "version_conflict" not in other_user_body

    sibling_tab = await client.post(
        f"/api/datasets/items/{lock_id}/review",
        json={**stale, "client_session_id": "other-maintainer-tab"},
        cookies=maintainer,
    )
    assert sibling_tab.status_code == 409
    sibling_body = sibling_tab.json()
    assert sibling_body["error"] == "item_locked"
    assert sibling_body["lock_owner"] == "alice_maint"
    assert sibling_body["same_user_other_tab"] is True
    assert "status_conflict" not in sibling_body
    assert "version_conflict" not in sibling_body

    # Even with the owning session the stale status precondition is reported
    # before the stale annotation version (status_conflict precedence).
    owning_tab = await client.post(
        f"/api/datasets/items/{lock_id}/review",
        json={**stale, "client_session_id": "holder-tab"},
        cookies=maintainer,
    )
    assert owning_tab.status_code == 409
    owning_body = owning_tab.json()
    assert owning_body["error"] == "status_conflict"
    assert owning_body["expected_status"] == "pending"
    assert owning_body["server_status"] == "in_review"
    assert owning_body["server_version"] == 1
    assert "base_version" not in owning_body


async def test_pg_review_version_conflict_during_concurrent_submit(
    test_env, monkeypatch
):
    client = test_env["client"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    item_id = await _seed_in_review_item(
        test_env, "pg_review_version_race_ds", status="annotating"
    )

    submit_paused = asyncio.Event()
    release_submit = asyncio.Event()
    review_entered = asyncio.Event()
    calls = 0
    original_lock = dataset_mutations._lock_item_row

    async def _controlled_lock(db, target_id: int):
        nonlocal calls
        calls += 1
        call_number = calls
        if call_number == 1:
            item = await original_lock(db, target_id)
            submit_paused.set()
            await release_submit.wait()
            return item
        review_entered.set()
        return await original_lock(db, target_id)

    monkeypatch.setattr(dataset_mutations, "_lock_item_row", _controlled_lock)

    async def _submit():
        return await client.post(
            f"/api/datasets/items/{item_id}/annotations",
            json={
                "boxes": [],
                "polygons": [],
                "as_draft": True,
                "base_version": 1,
                "client_session_id": "writer-tab",
                "note": "v2",
            },
            cookies=owner,
        )

    async def _review():
        return await client.post(
            f"/api/datasets/items/{item_id}/review",
            json={
                "decision": "approved",
                "base_version": 1,
                "expected_status": "annotating",
                "client_session_id": "reviewer-tab",
            },
            cookies=owner,
        )

    submit_task = asyncio.create_task(_submit())
    await asyncio.wait_for(submit_paused.wait(), timeout=5.0)
    review_task = asyncio.create_task(_review())
    await asyncio.wait_for(review_entered.wait(), timeout=5.0)
    release_submit.set()
    submit_res, review_res = await asyncio.gather(submit_task, review_task)

    assert submit_res.status_code == 200
    assert submit_res.json()["version"] == 2
    assert review_res.status_code == 409
    review_body = review_res.json()
    assert review_body["error"] == "version_conflict"
    assert review_body["server_version"] == 2
    assert review_body["base_version"] == 1
    assert review_body["item"]["id"] == item_id
    assert review_body["item"]["status"] == "annotating"
    assert calls == 2
