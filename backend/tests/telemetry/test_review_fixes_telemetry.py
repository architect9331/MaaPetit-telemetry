"""Regression tests for review fixes in telemetry/diagnostics/bundles/MCP routes."""

from __future__ import annotations

from datetime import datetime, timezone
import io
import json
import zipfile
from pathlib import Path

import httpx
import pytest
from sqlalchemy import delete, select

from app.core.security import hmac_anon_client, sanitize_error_text
from app.db.models import AuditLog, CatalogOverride, TelemetryEvent, TelemetryIngestCheckpoint
from app.services.bundles_service import MAX_INSPECT_ENTRIES, BundlesService
from app.services.glitchtip_service import GlitchTipService
from app.services.panel_service import load_base_catalog, load_effective_catalog
from app.services.telemetry_service import (
    _ANON_CLIENT_SALT,
    _fmt_day_from_stem,
    _load_locked_checkpoint,
    _parse_ts,
    _persist_anon_client_salt,
)


@pytest.mark.asyncio
async def test_ingest_uses_server_day_bucket_and_tolerates_malformed_metrics(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    owner = test_env["cookie_for"]("architect9331", "owner")

    # Future client clock + malformed metrics (NaN, string casts, bad numeric types)
    lines = [
        {
            "ts": "2099-01-01T00:00:00Z",
            "kind": "task_summary",
            "version": "0.2.6-beta.5",
            "client": "raw-client-xyz",
            "data": {
                "action": "maapetit.fishing",
                "outcome": "completed",
                "duration_s": float("nan"),
                "metrics": {
                    "mode": "coastal",
                    "casts": "not-a-number",
                    "catches": 3,
                    "walk_s": float("inf"),
                    "cancel_reasons": {"x": "bad"},
                    "route_style": "line",
                    "trees_chopped": "bad",
                    "observe_ms_p50": "bad",
                    "enable_sprint": "bad",
                },
            },
        },
        {
            "ts": "2026-12-14T10:00:00Z",
            "kind": "env_profile",
            "version": "0.2.6-beta.5",
            "client": "raw-client-abc",
            "data": {
                "os": "windows",
                "dpi_scale": float("nan"),
                "capture_ms_p50": "bad",
                "monitors": True,
                "cpu_cores": True,
            },
        },
    ]
    raw = "\n".join(json.dumps(x) for x in lines)
    (settings.telemetry_dir / "20261214.jsonl").write_text(raw, encoding="utf-8")

    r_sync = await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner)
    assert r_sync.status_code == 200
    assert r_sync.json()["result"]["inserted"] == 2

    r_dash = await client.get("/api/dashboard?days=7", cookies=owner)
    assert r_dash.status_code == 200
    body = r_dash.json()
    assert "2026-12-14" in body["overview"]["date_range"]
    assert all(not d.startswith("2099") for d in body["overview"]["date_range"])

    r_fail = await client.get("/api/telemetry/failures?days=7", cookies=owner)
    assert r_fail.status_code == 200

    # Anonymous client hash is tied to the persistent per-install salt, not
    # session_secret, and the future client ts is pinned to the server file day.
    async with test_env["app"].state.session_factory() as db:
        rows = (
            await db.execute(select(TelemetryEvent).where(TelemetryEvent.client_anon_hash != ""))
        ).scalars().all()
    assert rows
    stored = {r.client_anon_hash for r in rows}
    salt_path = settings.data_dir / "anon_client_salt"
    assert salt_path.is_file()
    salt = _persist_anon_client_salt(settings)
    assert salt == salt_path.read_text(encoding="utf-8").strip()
    assert len(salt) >= 32
    expected = hmac_anon_client(salt, "raw-client-abc", "client")
    assert expected in stored
    assert hmac_anon_client(settings.session_secret, "raw-client-abc", "client") not in stored
    # Salt is stable across repeated calls/restarts (same file).
    assert _persist_anon_client_salt(settings) == salt
    future_rows = [r for r in rows if r.event_hash and r.ts.year == 2099]
    assert not future_rows
    assert all(r.day_bucket == "2026-12-14" for r in rows if r.day_bucket)
    assert all(r.ts.strftime("%Y-%m-%d") == "2026-12-14" for r in rows if r.ts)


@pytest.mark.asyncio
async def test_glitchtip_rejects_unicode_digits_and_sanitizes_recent_fields():
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/api/0/issues/42/"):
            return httpx.Response(200, json={"id": "42", "project": {"id": 1}, "title": "t", "count": 1})
        if url.endswith("/events/latest/"):
            return httpx.Response(200, json={"dateCreated": "2026-12-14T00:00:00Z", "message": "ok"})
        if url.endswith("/events/?limit=10"):
            return httpx.Response(
                200,
                json=[
                    {
                        "eventID": "e1",
                        "dateCreated": "2026-12-14T00:00:00Z",
                        "tags": [
                            {"key": "task.name", "value": "C:\\Users\\alice\\bot.py"},
                            {"key": "failure.node", "value": "192.168.1.10"},
                            {"key": "server_name", "value": "secret-host"},
                        ],
                    }
                ],
            )
        if "/comments/" in url:
            return httpx.Response(200, json=[])
        return httpx.Response(404, json={})

    settings = _gt_settings()
    gt = GlitchTipService(settings, http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    code, payload = await gt.get_issue_detail("²")
    assert code == 400 and payload["error"] == "invalid_issue_id"
    assert (await gt.update_issue_status("²", "resolved"))[0] == 400
    assert (await gt.add_issue_note("²", "hi"))[0] == 400

    code, payload = await gt.get_issue_detail("42")
    assert code == 200
    ev = payload["recent_events"][0]
    assert "alice" not in ev["task_name"] and "192.168.1.10" not in ev["failure_node"]
    assert "secret-host" not in json.dumps(payload)
    await gt._http_client.aclose()


def _gt_settings():
    from app.core.config import GlitchTipConfig, Settings

    return Settings(
        database_url="sqlite+aiosqlite:///:memory:",
        glitchtip=GlitchTipConfig(org="maapetit", project_id=1, token="tok"),
    )


def test_bundles_list_recent_rejects_symlink_escape_and_caps_entries(tmp_path: Path):
    bundles_dir = tmp_path / "bundles"
    bundles_dir.mkdir()
    outside = tmp_path / "outside.zip"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("a.txt", "x")
    outside.write_bytes(buf.getvalue())
    link_name = "b" * 64 + ".zip"
    (bundles_dir / link_name).symlink_to(outside)

    many_name = "c" * 64 + ".zip"
    buf2 = io.BytesIO()
    with zipfile.ZipFile(buf2, "w") as zf:
        for i in range(MAX_INSPECT_ENTRIES + 20):
            zf.writestr(f"f{i}.txt", "y")
    (bundles_dir / many_name).write_bytes(buf2.getvalue())

    payload = BundlesService(bundles_dir).list_recent()
    names = [b["name"] for b in payload["bundles"]]
    assert link_name not in names
    assert many_name in names
    assert payload["bundles"][0]["entry_count"] <= MAX_INSPECT_ENTRIES


@pytest.mark.asyncio
async def test_mcp_delete_returns_405_with_allow(test_env):
    r = await test_env["client"].delete("/mcp")
    assert r.status_code == 405
    assert r.headers.get("allow") == "POST"


@pytest.mark.asyncio
async def test_glitchtip_note_includes_actor_prefix():
    captured: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/api/0/issues/42/"):
            return httpx.Response(200, json={"id": "42", "project": {"id": 1}, "title": "t", "count": 1})
        if url.endswith("/comments/"):
            captured["body"] = json.loads(request.content.decode())
            return httpx.Response(200, json={"id": "c1", "data": {"text": captured["body"]["data"]["text"]}})
        return httpx.Response(404, json={})

    gt = GlitchTipService(_gt_settings(), http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    code, payload = await gt.add_issue_note("42", "looking into it", actor="alice_maint")
    assert code == 200
    assert captured["body"]["data"]["text"] == "[@alice_maint] looking into it"
    assert payload["comment"]["text"] == "[@alice_maint] looking into it"
    await gt._http_client.aclose()


@pytest.mark.asyncio
async def test_failures_include_unreleased_only_for_l3(test_env):
    client = test_env["client"]
    settings = test_env["settings"]
    owner = test_env["cookie_for"]("architect9331", "owner")
    l2 = test_env["cookie_for"]("bob_core", "core")
    line = {
        "ts": "2026-12-14T10:00:00Z",
        "kind": "task_summary",
        "version": "100.0.3",
        "client": "unrel-fail",
        "data": {"action": "maapetit.fishing", "outcome": "failed", "duration_s": 5},
    }
    (settings.telemetry_dir / "20261214.jsonl").write_text(json.dumps(line), encoding="utf-8")
    r_sync = await client.post("/api/admin/sync", json={"target": "telemetry"}, cookies=owner)
    assert r_sync.status_code == 200

    r_l2 = await client.get("/api/telemetry/failures?days=7&include_unreleased=true", cookies=l2)
    assert r_l2.status_code == 200
    assert r_l2.json()["total_shown"] == 0

    r_l3 = await client.get("/api/telemetry/failures?days=7&include_unreleased=true", cookies=owner)
    assert r_l3.status_code == 200
    assert r_l3.json()["total_shown"] == 1


@pytest.mark.asyncio
async def test_window_excludes_legacy_future_day_buckets_and_checkpoint_does_not_commit_caller(test_env):
    sf = test_env["app"].state.session_factory
    async with sf() as db:
        db.add(
            TelemetryEvent(
                event_hash="legacy-future-row",
                ts=datetime(2099, 1, 1, tzinfo=timezone.utc),
                day_bucket="2099-01-01",
                kind="task_summary",
                version="0.2.6-beta.5",
                client_anon_hash="abc",
                action="maapetit.fishing",
                outcome="failed",
                duration_s=1.0,
                stop_reason="",
                data={},
            )
        )
        await db.commit()

    # Caller has pending work; checkpoint creation must neither commit the
    # caller's work nor roll back the caller's transaction.
    async with sf() as db:
        db.add(AuditLog(actor="caller", actor_tier="", category="test", action="pending", target="x", detail={}))
        await db.flush()
        cp, existed = await _load_locked_checkpoint(db, "pending-uncommitted.jsonl")
        assert cp is not None and existed is False
        assert db.in_transaction()
        await db.rollback()

    async with sf() as db:
        legacy = (
            await db.execute(select(TelemetryEvent).where(TelemetryEvent.event_hash == "legacy-future-row"))
        ).scalars().all()
        assert len(legacy) == 1
        audits = (await db.execute(select(AuditLog).where(AuditLog.actor == "caller"))).scalars().all()
        assert audits == []
        cps = (
            await db.execute(
                select(TelemetryIngestCheckpoint).where(
                    TelemetryIngestCheckpoint.filename == "pending-uncommitted.jsonl"
                )
            )
        ).scalars().all()
        assert cps == []
        await db.execute(delete(TelemetryEvent).where(TelemetryEvent.event_hash == "legacy-future-row"))
        await db.commit()

    owner = test_env["cookie_for"]("architect9331", "owner")
    r = await test_env["client"].get("/api/dashboard?days=7", cookies=owner)
    assert r.status_code == 200
    assert all(not d.startswith("2099") for d in r.json()["overview"]["date_range"])


def test_invalid_day_stem_and_ts_clamping():
    assert _fmt_day_from_stem("00000000") == ""
    assert _fmt_day_from_stem("20261332") == ""
    assert _fmt_day_from_stem("20261214") == "2026-12-14"
    dt, day = _parse_ts("2099-01-01T10:20:30Z", "2026-12-14")
    assert day == "2026-12-14"
    assert dt.strftime("%Y-%m-%d %H:%M:%S") == "2026-12-14 10:20:30"
    dt2, day2 = _parse_ts("bad-ts", "2026-12-14")
    assert day2 == "2026-12-14" and dt2.strftime("%Y-%m-%d") == "2026-12-14"


@pytest.mark.asyncio
async def test_panel_catalog_returns_copies_and_supports_overrides(test_env):
    # Mutating a returned base catalog must not poison the process cache.
    c1 = load_base_catalog()
    if c1.get("actions", {}).get("fishing_coastal", {}).get("label") is not None:
        c1["actions"]["fishing_coastal"]["label"] = "MUTATED"
        c2 = load_base_catalog()
        assert c2["actions"]["fishing_coastal"]["label"] != "MUTATED"

    sf = test_env["app"].state.session_factory
    async with sf() as db:
        db.add(CatalogOverride(section="nav_modes", key="isashani_only", value="自定义艾莎莎尼"))
        db.add(CatalogOverride(section="tree_route_styles", key="white_line", value="自定义白线"))
        await db.commit()
    async with sf() as db:
        eff = await load_effective_catalog(db)
        assert eff["nav_modes"]["isashani_only"] == "自定义艾莎莎尼"
        # Mutating the returned effective catalog must not affect the next call.
        eff["actions"]["fishing_coastal"]["label"] = "MUTATED2"
    async with sf() as db:
        eff2 = await load_effective_catalog(db)
        assert eff2["nav_modes"]["isashani_only"] == "自定义艾莎莎尼"
        assert eff2["actions"]["fishing_coastal"]["label"] != "MUTATED2"
