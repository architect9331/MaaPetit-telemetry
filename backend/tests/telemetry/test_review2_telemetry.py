"""Regression tests for PR #1 round-2 telemetry review fixes."""

from __future__ import annotations

import asyncio
import json
import threading

import pytest
from sqlalchemy import func, select

from app.db.models import TelemetryEvent, TelemetryIngestCheckpoint
from app.services import telemetry_ingest as telemetry_ingest_module
from app.services import telemetry_service as ts


@pytest.mark.asyncio
async def test_ingest_large_jsonl_processes_all_batches(test_env):
    """A file larger than _INGEST_CHUNK (1200 > 500) must be fully ingested."""
    settings = test_env["settings"]
    session_factory = test_env["app"].state.session_factory
    path = settings.telemetry_dir / "20261215.jsonl"

    lines = [
        json.dumps(
            {
                "ts": f"2026-12-15T10:{i % 60:02d}:{i % 60:02d}Z",
                "kind": "task_summary",
                "version": "0.2.6-beta.5",
                "client": f"bulk-client-{i}",
                "data": {
                    "action": "maapetit.fishing",
                    "outcome": "completed",
                    "duration_s": 10,
                },
            },
            ensure_ascii=False,
        )
        for i in range(1200)
    ]
    content = "\n".join(lines) + "\n"
    path.write_text(content, encoding="utf-8")

    async with session_factory() as db:
        result = await ts.ingest_telemetry_dir(db, settings)
    assert result["inserted"] == 1200
    assert result["skipped"] == 0

    async with session_factory() as db:
        count = (await db.execute(select(func.count(TelemetryEvent.id)))).scalar_one()
        assert count == 1200
        cp = await db.get(TelemetryIngestCheckpoint, "20261215.jsonl")
        assert cp is not None
        assert cp.byte_offset == len(content.encode("utf-8"))
        assert cp.line_count == 1200

    # A second pass must not re-read or duplicate any rows.
    async with session_factory() as db:
        result2 = await ts.ingest_telemetry_dir(db, settings)
    assert result2["inserted"] == 0
    async with session_factory() as db:
        count2 = (await db.execute(select(func.count(TelemetryEvent.id)))).scalar_one()
        assert count2 == 1200


def test_persist_salt_recovers_zero_byte_and_corrupt_files(test_env):
    settings = test_env["settings"]
    path = settings.data_dir / "anon_client_salt"
    ts._ANON_SALT_CACHE.pop(str(path), None)

    # 0-byte file from a crashed non-atomic write must be regenerated.
    path.write_bytes(b"")
    salt = ts._persist_anon_client_salt(settings)
    assert len(salt) >= 32
    assert path.read_text(encoding="utf-8").strip() == salt

    # Corrupted/non-UTF-8 content must also be replaced atomically.
    ts._ANON_SALT_CACHE.pop(str(path), None)
    path.write_bytes(b"corrupted\x00garbage")
    recovered = ts._persist_anon_client_salt(settings)
    assert recovered != "corrupted"
    assert len(recovered) >= 32
    assert path.read_text(encoding="utf-8").strip() == recovered

    # And the recovered salt is reused on later calls without rewriting.
    ts._ANON_SALT_CACHE.pop(str(path), None)
    assert ts._persist_anon_client_salt(settings) == recovered


def test_persist_salt_warns_and_falls_back_when_unwritable(test_env, monkeypatch, caplog):
    settings = test_env["settings"]
    path = settings.data_dir / "anon_client_salt"
    ts._ANON_SALT_CACHE.pop(str(path), None)
    if path.exists():
        path.unlink()

    def _boom(_path, _salt):
        raise OSError("disk full")

    monkeypatch.setattr(telemetry_ingest_module, "_write_salt_atomic", _boom)
    with caplog.at_level("WARNING", logger="app.services.telemetry_ingest"):
        salt = ts._persist_anon_client_salt(settings)

    assert salt == ts._ANON_CLIENT_SALT
    assert any("anon_client_salt_unavailable" in rec.message for rec in caplog.records)


@pytest.mark.asyncio
async def test_ingest_salt_persistence_does_not_block_event_loop(test_env, monkeypatch):
    settings = test_env["settings"]
    path = settings.telemetry_dir / "20261215.jsonl"
    path.write_text(
        json.dumps(
            {
                "ts": "2026-12-15T10:00:00Z",
                "kind": "task_summary",
                "version": "0.2.6-beta.5",
                "client": "loop-client",
                "data": {
                    "action": "maapetit.fishing",
                    "outcome": "completed",
                    "duration_s": 10,
                },
            }
        )
        + "\n",
        encoding="utf-8",
    )

    real_persist = ts._persist_anon_client_salt
    loop_thread_id = threading.get_ident()
    worker_thread_ids: list[int] = []
    worker_released_while_running: list[bool] = []
    entered = threading.Event()
    release = threading.Event()

    def _slow_persist(settings_arg):
        worker_thread_ids.append(threading.get_ident())
        entered.set()
        # The event loop must stay free to schedule `release.set` while this
        # worker is still blocked inside salt persistence.
        released = release.wait(timeout=5)
        worker_released_while_running.append(released)
        if not released:
            raise AssertionError("event loop blocked while persisting salt")
        return real_persist(settings_arg)

    # The facade passes its module-level salt resolver into the ingest
    # implementation, which must invoke it off the event loop.
    monkeypatch.setattr(ts, "_persist_anon_client_salt", _slow_persist)

    async with test_env["app"].state.session_factory() as db:
        ingest_task = asyncio.create_task(ts.ingest_telemetry_dir(db, settings))
        # Wait off-loop until the worker enters salt persistence, then queue the
        # release callback on the event loop. If the loop were blocked, the
        # worker's wait would time out before the callback could run.
        started = await asyncio.to_thread(entered.wait, 5)
        assert started, "salt persistence worker never started"
        asyncio.get_running_loop().call_soon(release.set)
        result = await ingest_task

    assert result["inserted"] == 1
    assert worker_thread_ids and worker_thread_ids[0] != loop_thread_id
    assert worker_released_while_running == [True]
