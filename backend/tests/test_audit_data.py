"""Regression tests for the Lane C audit findings (data services, concurrency, archive safety).

Covers: H6 (ZIP bomb / entry path normalisation), H7 (preannotation import),
H8 (MCP exception rollback + error redaction), H9 (lock bypass with empty
session id), H10 (half-line checkpoint offset, batched ingest, SQL pushdowns),
M7 (release atomicity / disk cleanup), M9 (batched queries, arg validation).
"""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

from PIL import Image
import pytest
from sqlalchemy import func, select

from app.db.models import AuditLog, DatasetItem, RawSample, TelemetryEvent, TelemetryIngestCheckpoint
from app.services import bundles_service
from app.services.bundles_service import BundlesService


def _png_bytes(color: tuple[int, int, int] = (30, 130, 210), size: tuple[int, int] = (64, 64)) -> bytes:
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


async def _mcp_call(client, token: str, name: str, arguments: dict | None = None, req_id: int = 1):
    return await client.post(
        "/mcp",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments or {}},
        },
    )


def _tool_payload(resp) -> dict:
    body = resp.json()
    assert "result" in body, body
    return json.loads(body["result"]["content"][0]["text"])


# --------------------------------------------------------------------------- #
# H6 - ZIP bomb: never trust the header `file_size`
# --------------------------------------------------------------------------- #
def _make_zip_bomb(path: Path, declared_name: str = "images/boom.png", real_mb: int = 20, forged_size: int = 4096) -> None:
    """A ZIP whose header claims a tiny size but really expands far beyond the cap."""
    payload = b"\0" * (real_mb * 1024 * 1024)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(declared_name, payload)
    raw = bytearray(buf.getvalue())
    # Forge the uncompressed size in both the local header and the central directory.
    forged = forged_size.to_bytes(4, "little")
    local = raw.find(b"PK\x03\x04")
    raw[local + 22 : local + 26] = forged
    central = raw.find(b"PK\x01\x02")
    raw[central + 24 : central + 28] = forged
    path.write_bytes(bytes(raw))


def test_bundle_entry_image_read_is_stream_capped(tmp_path: Path, monkeypatch):
    bundles_dir = tmp_path / "bundles"
    bundles_dir.mkdir()
    name = "a" * 64 + ".zip"
    _make_zip_bomb(bundles_dir / name)
    svc = BundlesService(bundles_dir)

    # 1. The forged header must never reach the "read everything into memory" path.
    def _forbidden_read(self, *args, **kwargs):  # pragma: no cover - asserted below
        raise AssertionError("zf.read() must not be used: it trusts the ZIP header")

    monkeypatch.setattr(zipfile.ZipFile, "read", _forbidden_read)

    code, raw, _ctype = svc.read_entry_image(name, "images/boom.png")
    assert code == 413
    assert raw == b""

    monkeypatch.undo()

    # 2. Honest but oversized entries are refused up front with 413, no allocation.
    big = io.BytesIO()
    with zipfile.ZipFile(big, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("images/big.png", b"\0" * (15 * 1024 * 1024))
    (bundles_dir / name).write_bytes(big.getvalue())
    code2, raw2, _ctype2 = svc.read_entry_image(name, "images/big.png")
    assert code2 == 413 and raw2 == b""

    # 3. The streamed read itself is capped: a valid entry larger than the cap is
    #    refused even though its header is honest and small.
    small_cap = io.BytesIO()
    with zipfile.ZipFile(small_cap, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("images/ok.png", b"\0" * 8192)
    (bundles_dir / name).write_bytes(small_cap.getvalue())
    monkeypatch.setattr(bundles_service, "MAX_ENTRY_IMAGE_BYTES", 4096)
    code3, raw3, _ctype3 = svc.read_entry_image(name, "images/ok.png")
    assert code3 == 413 and raw3 == b""


def test_bundle_inspect_preview_stream_is_capped(tmp_path: Path, monkeypatch):
    bundles_dir = tmp_path / "bundles"
    bundles_dir.mkdir()
    name = "b" * 64 + ".zip"
    # Header forges 4096 bytes; the entry really expands to 8 MiB.
    _make_zip_bomb(bundles_dir / name, declared_name="logs/run.log", real_mb=8, forged_size=4096)

    # Cap sits above the forged header size, so only the streamed read can catch it.
    monkeypatch.setattr(bundles_service, "MAX_ENTRY_PREVIEW_BYTES", 8192)
    monkeypatch.setattr(bundles_service, "MAX_TOTAL_PREVIEW_BYTES", 65536)

    def _forbidden_read(self, *args, **kwargs):  # pragma: no cover - asserted below
        raise AssertionError("zf.read() must not be used: it trusts the ZIP header")

    monkeypatch.setattr(zipfile.ZipFile, "read", _forbidden_read)

    svc = BundlesService(bundles_dir)
    code, payload = svc.inspect_bundle(name)
    assert code == 200
    entry = payload["bundle"]["entries"][0]
    assert entry["kind"] == "text"
    # No preview bytes were loaded for the bomb, and the marker is set.
    assert entry["preview"] == ""
    assert entry["preview_truncated"] is True


def test_bundle_inspect_respects_total_preview_budget(tmp_path: Path, monkeypatch):
    bundles_dir = tmp_path / "bundles"
    bundles_dir.mkdir()
    name = "d" * 64 + ".zip"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for i in range(6):
            zf.writestr(f"logs/run{i}.log", "x" * 10000)
    (bundles_dir / name).write_bytes(buf.getvalue())

    monkeypatch.setattr(bundles_service, "MAX_ENTRY_PREVIEW_BYTES", 10000)
    monkeypatch.setattr(bundles_service, "MAX_TOTAL_PREVIEW_BYTES", 25000)

    svc = BundlesService(bundles_dir)
    code, payload = svc.inspect_bundle(name)
    assert code == 200
    entries = payload["bundle"]["entries"]
    with_preview = [e for e in entries if e.get("preview")]
    truncated = [e for e in entries if e.get("preview_truncated")]
    # Cumulative budget: at most 2 previews fit in 25000 bytes, the rest are skipped.
    assert len(with_preview) == 2
    assert len(with_preview) + len(truncated) == len(entries)


def test_bundle_entry_lookup_normalizes_windows_separators(tmp_path: Path):
    bundles_dir = tmp_path / "bundles"
    bundles_dir.mkdir()
    name = "c" * 64 + ".zip"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("images\\screen.png", _png_bytes())
    (bundles_dir / name).write_bytes(buf.getvalue())

    svc = BundlesService(bundles_dir)
    # Caller asks with forward slashes; the ZIP stored backslashes (Windows agent).
    code, raw, ctype = svc.read_entry_image(name, "images/screen.png")
    assert code == 200 and raw and ctype == "image/png"


# --------------------------------------------------------------------------- #
# H7 - preannotation import: ownership validation + actually works
# --------------------------------------------------------------------------- #
async def _seed_two_datasets(client, cookie_for) -> dict:
    settings_cookies = cookie_for("alice_maint", "maintainer")
    owner_cookies = cookie_for("architect9331", "owner")
    return {"l3": settings_cookies, "owner": owner_cookies}


@pytest.mark.asyncio
async def test_preannotation_import_rejects_foreign_dataset_items(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-080000_v0.2.6-beta.5_aabbccddeeff_001122334401.png").write_bytes(_png_bytes((10, 10, 10)))
    (sdir / "20261214-080001_v0.2.6-beta.5_aabbccddeeff_001122334402.png").write_bytes(_png_bytes((90, 90, 90)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    samples = (await client.get("/api/samples", cookies=l3)).json()["items"]
    toks = [s["id"] for s in samples]

    for ds_id in ("pre_ds_a", "pre_ds_b"):
        r = await client.post(
            "/api/datasets",
            json={
                "id": ds_id,
                "name": ds_id,
                "task_type": "yolo",
                "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
            },
            cookies=l3,
        )
        assert r.status_code == 201
    assert (
        await client.post(
            "/api/samples/promote",
            json={"dataset_id": "pre_ds_a", "sample_tokens": [toks[0]], "split": "train"},
            cookies=l3,
        )
    ).status_code == 200
    assert (
        await client.post(
            "/api/samples/promote",
            json={"dataset_id": "pre_ds_b", "sample_tokens": [toks[1]], "split": "train"},
            cookies=l3,
        )
    ).status_code == 200

    item_a = (await client.get("/api/datasets/pre_ds_a/items", cookies=l3)).json()["items"][0]
    item_b = (await client.get("/api/datasets/pre_ds_b/items", cookies=l3)).json()["items"][0]

    # Item belonging to another dataset must be rejected (IDOR guard).
    r_idor = await client.post(
        "/api/datasets/pre_ds_a/preannotations/import",
        json={
            "items": [
                {
                    "item_id": item_b["id"],
                    "boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}],
                }
            ]
        },
        cookies=l3,
    )
    assert r_idor.status_code == 404
    assert r_idor.json()["error"] == "item_not_in_dataset"
    assert item_b["id"] in r_idor.json()["item_ids"]

    # ... and nothing was written into the foreign dataset.
    hist_b = (await client.get(f"/api/datasets/items/{item_b['id']}/annotations", cookies=l3)).json()
    assert hist_b["history"] == []

    # Mixed batch (one owned + one foreign) is rejected as a whole.
    r_mixed = await client.post(
        "/api/datasets/pre_ds_a/preannotations/import",
        json={
            "items": [
                {"item_id": item_a["id"], "boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}]},
                {"item_id": item_b["id"], "boxes": [{"cls": 0, "cx": 0.4, "cy": 0.4, "w": 0.2, "h": 0.2}]},
            ]
        },
        cookies=l3,
    )
    assert r_mixed.status_code == 404
    hist_a = (await client.get(f"/api/datasets/items/{item_a['id']}/annotations", cookies=l3)).json()
    assert hist_a["history"] == []


@pytest.mark.asyncio
async def test_preannotation_import_succeeds_without_held_lock(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-081000_v0.2.6-beta.5_aabbccddeeff_001122334411.png").write_bytes(_png_bytes((15, 90, 190)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]

    await client.post(
        "/api/datasets",
        json={
            "id": "pre_ds_ok",
            "name": "pre ok",
            "task_type": "yolo",
            "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
        },
        cookies=l3,
    )
    assert (
        await client.post(
            "/api/samples/promote",
            json={"dataset_id": "pre_ds_ok", "sample_tokens": [tok], "split": "train"},
            cookies=l3,
        )
    ).status_code == 200
    item = (await client.get("/api/datasets/pre_ds_ok/items", cookies=l3)).json()["items"][0]

    # Previously this always returned errors=[{error: "lock_required"}] -> saved=0.
    r = await client.post(
        "/api/datasets/pre_ds_ok/preannotations/import",
        json={
            "items": [
                {"item_id": item["id"], "boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.3, "h": 0.3}]}
            ]
        },
        cookies=l3,
    )
    assert r.status_code == 200
    assert r.json()["saved"] == 1 and r.json()["errors"] == []

    hist = (await client.get(f"/api/datasets/items/{item['id']}/annotations", cookies=l3)).json()
    assert len(hist["history"]) == 1
    assert hist["history"][0]["source"] == "preannotation"
    # Human-in-the-loop guardrail: machine preannotation never auto-approves.
    refreshed = (await client.get("/api/datasets/pre_ds_ok/items", cookies=l3)).json()["items"][0]
    assert refreshed["status"] == "ai_draft"
    assert refreshed["annotation_source"] == "preannotation"

    # Same guardrail as ai_mcp: an approved item is never overwritten.
    assert (
        await client.post(
            f"/api/datasets/items/{item['id']}/review", json={"decision": "approved"}, cookies=owner
        )
    ).status_code == 200
    r_prot = await client.post(
        "/api/datasets/pre_ds_ok/preannotations/import",
        json={
            "items": [
                {"item_id": item["id"], "boxes": [{"cls": 0, "cx": 0.2, "cy": 0.2, "w": 0.1, "h": 0.1}]}
            ]
        },
        cookies=l3,
    )
    assert r_prot.status_code == 200
    assert r_prot.json()["saved"] == 0
    assert r_prot.json()["errors"][0]["error"] == "human_annotation_protected"


# --------------------------------------------------------------------------- #
# H8 - MCP tool exception: session stays usable and errors are redacted
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_mcp_tool_exception_rolls_back_and_redacts(test_env, monkeypatch):
    client = test_env["client"]
    app = test_env["app"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")

    tok = (
        await client.post("/api/mcp/tokens", json={"label": "boom", "allow_annotate": True}, cookies=l3)
    ).json()["token"]["token"]

    from app.mcp import handler as mcp_handler

    secret_detail = (
        "psycopg error: relation \"telemetry_events\" does not exist "
        "at postgresql://maapetit:s3cr3t@10.0.0.7:5432/maapetit_telemetry"
    )

    async def _explode(*args, **kwargs):
        # Emulate a failed statement: the session is poisoned until rollback.
        raise RuntimeError(secret_detail)

    monkeypatch.setattr(mcp_handler, "_execute_tool", _explode)

    r_boom = await _mcp_call(client, tok, "telemetry_query", {"view": "overview"})
    assert r_boom.status_code == 200
    payload = _tool_payload(r_boom)
    assert payload["error"] == "internal_error"
    text = json.dumps(payload)
    # No SQL, host, port, credentials or driver class name leaked to the caller.
    assert "s3cr3t" not in text
    assert "10.0.0.7" not in text
    assert "postgresql" not in text
    assert "telemetry_events" not in text
    assert payload["ref"]

    # The failure path kept the session/audit usable: this tool call was audited.
    async with app.state.session_factory() as db:
        cnt = (
            await db.execute(
                select(func.count(AuditLog.id)).where(
                    AuditLog.category == "mcp",
                    AuditLog.action == "tool_call",
                    AuditLog.target == "telemetry_query",
                )
            )
        ).scalar_one()
    assert cnt >= 1

    # A subsequent (healthy) tool call on a new request still succeeds.
    monkeypatch.undo()
    r_ok = await _mcp_call(client, tok, "platform_whoami", {})
    assert r_ok.status_code == 200
    assert _tool_payload(r_ok)["login"] == "alice_maint"


@pytest.mark.asyncio
async def test_mcp_tool_exception_preserves_db_session_usability(test_env, monkeypatch):
    """A failed statement must be followed by a rollback so audit/stat writes still land."""
    client = test_env["client"]
    app = test_env["app"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")

    tok_obj = (
        await client.post("/api/mcp/tokens", json={"label": "boom2", "allow_annotate": True}, cookies=l3)
    ).json()["token"]
    tok, tok_id = tok_obj["token"], tok_obj["id"]

    from app.mcp import handler as mcp_handler
    from sqlalchemy.ext.asyncio import AsyncSession

    rollbacks = {"n": 0}
    real_rollback = AsyncSession.rollback

    async def _counting_rollback(self):
        rollbacks["n"] += 1
        return await real_rollback(self)

    monkeypatch.setattr(AsyncSession, "rollback", _counting_rollback)

    async def _poisoned_execute(*, db, name, **kwargs):
        # Execute a genuinely failing statement so the SQLAlchemy transaction is
        # marked for rollback — the same state a failed statement leaves behind
        # on PostgreSQL (where any further query raises PendingRollbackError).
        from sqlalchemy import text

        await db.execute(text("SELECT * FROM table_that_does_not_exist"))
        raise AssertionError("expected the statement above to fail")

    monkeypatch.setattr(mcp_handler, "_execute_tool", _poisoned_execute)

    r = await _mcp_call(client, tok, "telemetry_query", {"view": "overview"})
    assert r.status_code == 200
    assert _tool_payload(r)["error"] == "internal_error"
    assert rollbacks["n"] >= 1, "the failed tool call was not rolled back"

    # The audit row and the token stats must both have been written afterwards.
    async with app.state.session_factory() as db:
        audits = (
            await db.execute(
                select(func.count(AuditLog.id)).where(
                    AuditLog.category == "mcp", AuditLog.target == "telemetry_query"
                )
            )
        ).scalar_one()
        from app.db.models import McpToken

        tok_row = await db.get(McpToken, tok_id)
    assert audits >= 1, "audit write lost after a failed tool call"
    assert tok_row is not None and int(tok_row.call_count or 0) >= 1

    # After the rollback, a healthy tool call on the same token still works.
    monkeypatch.undo()
    r_ok = await _mcp_call(client, tok, "platform_whoami", {})
    assert r_ok.status_code == 200
    assert _tool_payload(r_ok)["login"] == "alice_maint"


@pytest.mark.asyncio
async def test_mcp_invalid_int_argument_returns_jsonrpc_error(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    l1 = cookie_for("carol_contrib", "contributor")

    tok = (
        await client.post("/api/mcp/tokens", json={"label": "l1", "allow_annotate": False}, cookies=l1)
    ).json()["token"]["token"]

    r_bad = await _mcp_call(client, tok, "telemetry_query", {"view": "overview", "days": "not-a-number"})
    assert r_bad.status_code == 200
    body = r_bad.json()
    assert body["error"]["code"] == -32602
    assert "days" in body["error"]["message"]

    # max_rank is enforced for tools/call, not only in tools/list.
    l3 = cookie_for("alice_maint", "maintainer")
    tok3 = (
        await client.post("/api/mcp/tokens", json={"label": "l3", "allow_annotate": True}, cookies=l3)
    ).json()["token"]["token"]
    r_max = await _mcp_call(
        client, tok3, "platform_request_access", {"requested_tier": "core", "reason": "test"}
    )
    assert r_max.status_code == 200
    assert _tool_payload(r_max)["error"] == "tool_not_applicable_for_tier"


# --------------------------------------------------------------------------- #
# H9 - empty client_session_id must not bypass an existing lock
# --------------------------------------------------------------------------- #
async def _make_dataset_with_item(client, settings, cookie_for, ds_id: str) -> dict:
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")
    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / f"20261214-090000_v0.2.6-beta.5_aabbccddeeff_{abs(hash(ds_id)) % 10**12:012d}.png").write_bytes(
        _png_bytes((40, 140, 200))
    )
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    samples = (await client.get("/api/samples?triage_status=pending", cookies=l3)).json()["items"]
    tok = samples[0]["id"]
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
    return {"item": item, "l3": l3, "owner": owner}


@pytest.mark.asyncio
async def test_empty_session_id_does_not_bypass_item_lock(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    ctx = await _make_dataset_with_item(client, settings, cookie_for, "lock_ds_1")
    item, l3 = ctx["item"], ctx["l3"]

    # Tab A holds the lock under the same account.
    r_claim = await client.post(
        f"/api/datasets/items/{item['id']}/claim",
        json={"client_session_id": "tab-a"},
        cookies=l3,
    )
    assert r_claim.status_code == 200

    # A caller that omits client_session_id must NOT silently take the lock.
    body = {"boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}]}
    r_submit = await client.post(f"/api/datasets/items/{item['id']}/annotations", json=body, cookies=l3)
    assert r_submit.status_code == 409
    assert r_submit.json()["error"] == "item_locked"
    assert r_submit.json()["same_user_other_tab"] is True

    r_claim_again = await client.post(f"/api/datasets/items/{item['id']}/claim", json={}, cookies=l3)
    assert r_claim_again.status_code == 409

    # The legitimate session still works.
    r_ok = await client.post(
        f"/api/datasets/items/{item['id']}/annotations",
        json={**body, "client_session_id": "tab-a"},
        cookies=l3,
    )
    assert r_ok.status_code == 200


@pytest.mark.asyncio
async def test_auto_split_refuses_items_with_active_locks(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    ctx = await _make_dataset_with_item(client, settings, cookie_for, "lock_ds_2")
    item, l3 = ctx["item"], ctx["l3"]

    assert (
        await client.post(
            f"/api/datasets/items/{item['id']}/claim", json={"client_session_id": "tab-a"}, cookies=l3
        )
    ).status_code == 200
    r_split = await client.post(
        "/api/datasets/lock_ds_2/auto-split",
        json={"train_ratio": 100, "val_ratio": 0, "test_ratio": 0},
        cookies=l3,
    )
    assert r_split.status_code == 409
    assert r_split.json()["error"] == "items_locked"
    assert item["id"] in r_split.json()["locked_item_ids"]

    # After releasing the lock the split works again.
    assert (
        await client.post(
            f"/api/datasets/items/{item['id']}/release", json={"client_session_id": "tab-a"}, cookies=l3
        )
    ).status_code == 200
    r_split2 = await client.post(
        "/api/datasets/lock_ds_2/auto-split",
        json={"train_ratio": 100, "val_ratio": 0, "test_ratio": 0},
        cookies=l3,
    )
    assert r_split2.status_code == 200


# --------------------------------------------------------------------------- #
# H10 - telemetry ingest: half-line offset, batching, SQL pushdown + sanitize
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_telemetry_ingest_does_not_advance_past_half_line(test_env):
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    owner = test_env["cookie_for"]("architect9331", "owner")

    jsonl = settings.telemetry_dir / "20261215.jsonl"
    line1 = json.dumps({
        "ts": "2026-12-15T10:00:00Z",
        "kind": "task_summary",
        "version": "0.2.6-beta.5",
        "client": "c1",
        "data": {"action": "maapetit.fishing", "outcome": "completed", "duration_s": 10},
    })
    line2 = json.dumps({
        "ts": "2026-12-15T10:05:00Z",
        "kind": "task_summary",
        "version": "0.2.6-beta.5",
        "client": "c2",
        "data": {"action": "maapetit.fishing", "outcome": "failed", "duration_s": 20},
    })
    full = f"{line1}\n{line2}\n"
    # Writer has flushed line 1 plus only the first half of line 2.
    partial_len = len(line1) + 1 + len(line2) // 2
    jsonl.write_text(full[:partial_len], encoding="utf-8")

    r1 = await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner)
    assert r1.status_code == 200 and r1.json()["result"]["inserted"] == 1

    async with app.state.session_factory() as db:
        cp = await db.get(TelemetryIngestCheckpoint, "20261215.jsonl")
        assert cp.byte_offset == len(line1) + 1, "offset advanced past a half-written line"

    # The rest of line 2 arrives: it must now parse and be ingested.
    jsonl.write_text(full, encoding="utf-8")
    r2 = await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner)
    assert r2.status_code == 200 and r2.json()["result"]["inserted"] == 1

    async with app.state.session_factory() as db:
        cp = await db.get(TelemetryIngestCheckpoint, "20261215.jsonl")
        assert cp.byte_offset == len(full)
        total = (await db.execute(select(func.count(TelemetryEvent.id)))).scalar_one()
        assert total == 2
        actions = set((await db.execute(select(TelemetryEvent.action))).scalars().all())
        assert actions == {"maapetit.fishing"}


@pytest.mark.asyncio
async def test_telemetry_failures_sql_pushdown_and_error_sanitization(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    l2 = test_env["cookie_for"]("bob_core", "core")

    lines = []
    for i in range(12):
        lines.append(json.dumps({
            "ts": f"2026-12-15T10:{i:02d}:00Z",
            "kind": "task_summary",
            "version": "0.2.6-beta.5",
            "client": f"cli{i}",
            "data": {"action": "maapetit.fishing", "outcome": "completed", "duration_s": 30},
        }))
    lines.append(json.dumps({
        "ts": "2026-12-15T11:00:00Z",
        "kind": "task_summary",
        "version": "0.2.6-beta.5",
        "client": "bad",
        "data": {
            "action": "maapetit.fishing",
            "outcome": "exception",
            "duration_s": 5,
            "error": (
                "Traceback at C:\\Users\\Alice\\bot.py uid UID:123456789 "
                "host 192.168.1.55 mail dev@example.com"
            ),
        },
    }))
    (settings.telemetry_dir / "20261215.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
    await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner)

    r = await client.get("/api/telemetry/failures?days=7&outcome=exception", cookies=l2)
    assert r.status_code == 200
    body = r.json()
    assert body["total_shown"] == 1
    item = body["items"][0]
    assert item["outcome"] == "exception"
    err = item["error"]
    for leak in ("Alice", "123456789", "192.168.1.55", "dev@example.com"):
        assert leak not in err, f"unsanitized error leaked {leak!r}: {err!r}"
    # Facet counts still cover the whole filtered window (SQL GROUP BY).
    assert body["actions"][0]["id"] == "maapetit.fishing"


@pytest.mark.asyncio
async def test_release_diff_loads_window_once(test_env, monkeypatch):
    client = test_env["client"]
    settings = test_env["settings"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    l2 = test_env["cookie_for"]("bob_core", "core")

    lines = [
        {
            "ts": "2026-12-15T10:00:00Z",
            "kind": "task_summary",
            "version": "0.2.6-beta.5",
            "client": "c1",
            "data": {"action": "maapetit.fishing", "outcome": "completed", "duration_s": 30},
        }
        for _ in range(6)
    ] + [
        {
            "ts": "2026-12-14T10:00:00Z",
            "kind": "task_summary",
            "version": "0.2.6-beta.4",
            "client": "c2",
            "data": {"action": "maapetit.fishing", "outcome": "failed", "duration_s": 20},
        }
        for _ in range(6)
    ]
    (settings.telemetry_dir / "20261215.jsonl").write_text(
        "\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8"
    )
    await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner)

    from app.services import telemetry_service as ts

    calls = {"n": 0}
    real_loader = ts._load_window_events

    async def _counting_loader(db, days):
        calls["n"] += 1
        return await real_loader(db, days)

    monkeypatch.setattr(ts, "_load_window_events", _counting_loader)

    r = await client.get("/api/diff?base=0.2.6-beta.4&target=0.2.6-beta.5", cookies=l2)
    assert r.status_code == 200 and r.json()["available"] is True
    assert calls["n"] == 1, f"release diff re-read the event window {calls['n']} times"


# --------------------------------------------------------------------------- #
# M7 / M9 - release atomicity, disk cleanup, batched listing
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_batch_delete_removes_disk_files(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-100000_v0.2.6-beta.5_aabbccddeeff_001122334421.png").write_bytes(_png_bytes((70, 20, 20)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]

    await client.post(
        "/api/datasets",
        json={
            "id": "del_ds_seg",
            "name": "del seg",
            "task_type": "seg",
            "classes": [{"id": 1, "name": "water", "label": "海面"}],
        },
        cookies=l3,
    )
    await client.post(
        "/api/samples/promote",
        json={"dataset_id": "del_ds_seg", "sample_tokens": [tok], "split": "train"},
        cookies=l3,
    )
    item = (await client.get("/api/datasets/del_ds_seg/items", cookies=l3)).json()["items"][0]
    r_ann = await client.post(
        f"/api/datasets/items/{item['id']}/annotations",
        json={
            "polygons": [{"cls": 1, "points": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]}],
            "auto_approve": True,
        },
        cookies=l3,
    )
    assert r_ann.status_code == 200

    img_path = settings.datasets_dir / "del_ds_seg" / "images" / "train" / item["name"]
    mask_files = list((settings.datasets_dir / "del_ds_seg" / "masks" / "train").glob("*.png"))
    assert img_path.is_file() and len(mask_files) == 1
    mask_path = mask_files[0]

    assert (
        await client.post(
            "/api/datasets/del_ds_seg/items/batch",
            json={"item_ids": [item["id"]], "action": "delete"},
            cookies=l3,
        )
    ).status_code == 200
    assert not img_path.exists(), "image file orphaned after batch delete"
    assert not mask_path.exists(), "mask file orphaned after batch delete"


@pytest.mark.asyncio
async def test_release_build_leaves_no_temp_files(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-110000_v0.2.6-beta.5_aabbccddeeff_001122334431.png").write_bytes(_png_bytes((5, 60, 120)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]

    await client.post(
        "/api/datasets",
        json={
            "id": "rel_ds",
            "name": "rel",
            "task_type": "yolo",
            "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
        },
        cookies=l3,
    )
    await client.post(
        "/api/samples/promote",
        json={"dataset_id": "rel_ds", "sample_tokens": [tok], "split": "train"},
        cookies=l3,
    )
    item = (await client.get("/api/datasets/rel_ds/items", cookies=l3)).json()["items"][0]
    await client.post(
        f"/api/datasets/items/{item['id']}/annotations",
        json={"boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.3, "h": 0.3}], "auto_approve": True},
        cookies=l3,
    )
    r_rel = await client.post("/api/datasets/rel_ds/releases", json={"version_tag": "v9"}, cookies=l3)
    assert r_rel.status_code == 201
    archives = settings.datasets_dir / "archives"
    names = sorted(p.name for p in archives.iterdir())
    assert names == ["rel_ds-v9.zip"], f"stray temp artifacts left behind: {names}"


@pytest.mark.asyncio
async def test_list_datasets_matches_per_dataset_counts(test_env):
    """Batched list_datasets must return exactly the counts/zip metadata of the old N+1 version."""
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    for i in range(3):
        (sdir / f"20261214-12000{i}_v0.2.6-beta.5_aabbccddeeff_00112233444{i}.png").write_bytes(
            _png_bytes((10 * i + 8, 40, 200))
        )
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    samples = (await client.get("/api/samples", cookies=l3)).json()["items"]
    toks = [s["id"] for s in samples]

    for ds_id in ("batch_ds_a", "batch_ds_b"):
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
        json={"dataset_id": "batch_ds_a", "sample_tokens": toks, "split": "train"},
        cookies=l3,
    )
    await client.post(
        "/api/samples/promote",
        json={"dataset_id": "batch_ds_b", "sample_tokens": toks[:1], "split": "val"},
        cookies=l3,
    )
    items_a = (await client.get("/api/datasets/batch_ds_a/items", cookies=l3)).json()["items"]
    await client.post(
        f"/api/datasets/items/{items_a[0]['id']}/annotations",
        json={"boxes": [{"cls": 0, "cx": 0.5, "cy": 0.5, "w": 0.2, "h": 0.2}], "auto_approve": True},
        cookies=l3,
    )
    r_rel = await client.post("/api/datasets/batch_ds_a/releases", json={"version_tag": "v1"}, cookies=l3)
    assert r_rel.status_code == 201

    listed = (await client.get("/api/datasets", cookies=l3)).json()["datasets"]
    by_id = {d["id"]: d for d in listed}
    a, b = by_id["batch_ds_a"], by_id["batch_ds_b"]
    assert a["total_items"] == 3 and a["split_counts"] == {"train": 3}
    assert a["status_counts"] == {"approved": 1, "pending": 2}
    assert a["zip_filename"] == "batch_ds_a-v1.zip"
    assert b["total_items"] == 1 and b["split_counts"] == {"val": 1}
    assert b["status_counts"] == {"pending": 1}
    assert b["zip_filename"] == "" and b["latest_release_id"] is None

    # Cross-check against the DB directly.
    async with app.state.session_factory() as db:
        n_a = (
            await db.execute(
                select(func.count(DatasetItem.id)).where(DatasetItem.dataset_id == "batch_ds_a")
            )
        ).scalar_one()
    assert a["total_items"] == n_a


@pytest.mark.asyncio
async def test_mcp_promote_records_real_triage_source(test_env):
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-130000_v0.2.6-beta.5_aabbccddeeff_001122334451.png").write_bytes(_png_bytes((8, 80, 80)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]

    await client.post(
        "/api/datasets",
        json={
            "id": "src_ds",
            "name": "src",
            "task_type": "yolo",
            "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
        },
        cookies=l3,
    )
    mcp_tok = (
        await client.post("/api/mcp/tokens", json={"label": "cur", "allow_annotate": True}, cookies=l3)
    ).json()["token"]["token"]
    r = await _mcp_call(
        client,
        mcp_tok,
        "dataset_promote_samples",
        {"dataset_id": "src_ds", "sample_tokens": [tok], "split": "train"},
    )
    assert r.status_code == 200 and _tool_payload(r)["promoted"] == 1

    async with app.state.session_factory() as db:
        sample = (
            await db.execute(select(RawSample).where(RawSample.token == tok))
        ).scalar_one()
        assert sample.triage_status == "keep"
        assert sample.triage_source == "ai_mcp"


@pytest.mark.asyncio
async def test_discarded_samples_are_not_promoted(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    sdir = settings.samples_dir / "startup_ocean" / "day_bright"
    sdir.mkdir(parents=True)
    (sdir / "20261214-140000_v0.2.6-beta.5_aabbccddeeff_001122334461.png").write_bytes(_png_bytes((3, 3, 200)))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    tok = (await client.get("/api/samples", cookies=l3)).json()["items"][0]["id"]
    assert (
        await client.post(f"/api/samples/{tok}/triage", json={"status": "discard"}, cookies=l3)
    ).status_code == 200

    await client.post(
        "/api/datasets",
        json={
            "id": "disc_ds",
            "name": "disc",
            "task_type": "yolo",
            "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
        },
        cookies=l3,
    )
    r = await client.post(
        "/api/samples/promote",
        json={"dataset_id": "disc_ds", "sample_tokens": [tok], "split": "train"},
        cookies=l3,
    )
    assert r.status_code == 200
    assert r.json()["promoted"] == 0 and r.json()["skipped"] == 1


@pytest.mark.asyncio
async def test_promote_does_not_collide_on_duplicate_filenames(test_env):
    """Two samples with the same filename in different subdirs must not overwrite each other."""
    client = test_env["client"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    l3 = cookie_for("alice_maint", "maintainer")
    owner = cookie_for("architect9331", "owner")

    same_name = "20261214-150000_v0.2.6-beta.5_aabbccddeeff_001122334471.png"
    for scene, color in (("startup_ocean", (200, 10, 10)), ("inland_startup", (10, 200, 10))):
        d = settings.samples_dir / scene / "day_bright"
        d.mkdir(parents=True)
        (d / same_name).write_bytes(_png_bytes(color))
    await client.post("/api/admin/sync", json={"target": "samples"}, cookies=owner)
    samples = (await client.get("/api/samples", cookies=l3)).json()["items"]
    assert len(samples) == 2
    toks = [s["id"] for s in samples]

    await client.post(
        "/api/datasets",
        json={
            "id": "clash_ds",
            "name": "clash",
            "task_type": "yolo",
            "classes": [{"id": 0, "name": "fish", "label": "鱼影"}],
        },
        cookies=l3,
    )
    r = await client.post(
        "/api/samples/promote",
        json={"dataset_id": "clash_ds", "sample_tokens": toks, "split": "train"},
        cookies=l3,
    )
    assert r.status_code == 200 and r.json()["promoted"] == 2
    images_dir = settings.datasets_dir / "clash_ds" / "images" / "train"
    assert len(list(images_dir.glob("*.png"))) == 2
    items = (await client.get("/api/datasets/clash_ds/items", cookies=l3)).json()["items"]
    assert len({it["token"] for it in items}) == 2
