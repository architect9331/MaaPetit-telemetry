"""Legacy data migration CLI: imports v2 JSON state, JSONL telemetry, samples, and datasets into PostgreSQL."""

from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any

from sqlalchemy import select

from app.core.config import Settings, load_settings
from app.core.rbac import ASSIGNABLE_TIERS, tier_rank
from app.db.base import Base, utcnow
from app.db.models import AccessRequest, AccessRoster, BlockedUser, McpToken
from app.db.session import create_engine_and_sessionmaker
from app.services.dataset_curation import sync_samples_dir
from app.services.dataset_legacy import import_legacy_datasets
from app.services.github_service import GitHubService
from app.services.telemetry_service import ingest_telemetry_dir
from app.core.scopes import normalize_requested_scopes


def _dt_from_epoch(ts: int | float | None) -> datetime | None:
    if not ts:
        return None
    return datetime.fromtimestamp(float(ts), tz=timezone.utc)


async def run_migration(settings: Settings, *, create_tables: bool = False) -> dict[str, Any]:
    engine, session_factory = create_engine_and_sessionmaker(settings.database_url)
    try:
        if create_tables:
            async with engine.begin() as conn:
                await conn.run_sync(Base.metadata.create_all)

        summary: dict[str, Any] = {}
        async with session_factory() as db:
            # 1. Seed official releases
            summary["releases_seeded"] = await GitHubService(settings).seed_official_releases(db)

            # 2. Import access_roster.json
            data_dir = Path(settings.data_dir)
            roster_file = data_dir / "access_roster.json"
            roster_cnt = 0
            blocked_cnt = 0
            if roster_file.is_file():
                obj = json.loads(roster_file.read_text(encoding="utf-8"))
                for login, info in (obj.get("members") or {}).items():
                    norm = str(login).strip().lower()
                    tier = str((info or {}).get("tier") or "").strip().lower()
                    if not norm or tier not in ASSIGNABLE_TIERS:
                        continue
                    if await db.get(AccessRoster, norm) is None:
                        db.add(
                            AccessRoster(
                                login=norm,
                                tier=tier,
                                note=str((info or {}).get("note") or "")[:512],
                                added_by=str((info or {}).get("added_by") or "legacy_migration")[:80],
                                created_at=_dt_from_epoch((info or {}).get("added_at")) or utcnow(),
                                updated_at=_dt_from_epoch((info or {}).get("updated_at")) or utcnow(),
                            )
                        )
                        roster_cnt += 1
                for b_login in obj.get("blocked") or []:
                    norm = str(b_login).strip().lower()
                    if norm and await db.get(BlockedUser, norm) is None:
                        db.add(BlockedUser(login=norm, reason="legacy_migration", blocked_by="legacy_migration"))
                        blocked_cnt += 1
                await db.commit()
            summary["roster_imported"] = roster_cnt
            summary["blocked_imported"] = blocked_cnt

            # 3. Import mcp_tokens.json
            tok_file = data_dir / "mcp_tokens.json"
            tok_cnt = 0
            if tok_file.is_file():
                obj = json.loads(tok_file.read_text(encoding="utf-8"))
                for t in obj.get("tokens") or []:
                    tid = str(t.get("id") or "").strip()
                    thash = str(t.get("hash") or "").strip()
                    if not tid or not thash:
                        continue
                    exists = (await db.execute(select(McpToken.id).where(McpToken.token_hash == thash))).scalar_one_or_none()
                    if exists is not None or await db.get(McpToken, tid) is not None:
                        continue
                    token_login = str(t.get("login") or "").lower()[:80]
                    # v2 tokens had no granular scopes and behaved as read tokens for the
                    # owner's tier. Expand legacy 'read' into canonical v3 scopes bounded by
                    # that tier, so admin_locked subset comparisons keep working later.
                    if token_login in settings.normalized_owners:
                        token_rank = tier_rank("owner")
                    else:
                        roster_row = await db.get(AccessRoster, token_login)
                        token_rank = tier_rank(roster_row.tier if roster_row is not None else "contributor")
                    canonical_scopes = normalize_requested_scopes(["read"], rank=token_rank) or ["telemetry:read"]
                    db.add(
                        McpToken(
                            id=tid,
                            token_hash=thash,
                            prefix=str(t.get("prefix") or "")[:32],
                            login=token_login,
                            label=str(t.get("label") or "Coding Agent")[:80],
                            scopes=canonical_scopes,
                            created_at=_dt_from_epoch(t.get("created_at")) or utcnow(),
                            last_used_at=_dt_from_epoch(t.get("last_used_at")),
                            revoked_at=_dt_from_epoch(t.get("revoked_at")),
                        )
                    )
                    tok_cnt += 1
                await db.commit()
            summary["mcp_tokens_imported"] = tok_cnt

            # 4. Import access_requests.json
            req_file = data_dir / "access_requests.json"
            req_cnt = 0
            if req_file.is_file():
                obj = json.loads(req_file.read_text(encoding="utf-8"))
                for r in obj.get("requests") or []:
                    rid = str(r.get("id") or "").strip()
                    if not rid or await db.get(AccessRequest, rid) is not None:
                        continue
                    db.add(
                        AccessRequest(
                            id=rid,
                            login=str(r.get("login") or "").lower()[:80],
                            current_tier=str(r.get("current_tier") or "contributor")[:32],
                            requested_tier=str(r.get("requested_tier") or "core")[:32],
                            reason=str(r.get("reason") or ""),
                            status=str(r.get("status") or "pending")[:24],
                            # v2 stored these as decided_by/decision_note/decided_at;
                            # accept both spellings so historical approvals aren't dropped.
                            reviewed_by=str(r.get("reviewed_by") or r.get("decided_by") or "")[:80],
                            review_note=str(r.get("review_note") or r.get("decision_note") or ""),
                            created_at=_dt_from_epoch(r.get("created_at")) or utcnow(),
                            reviewed_at=(
                                _dt_from_epoch(r.get("reviewed_at"))
                                or _dt_from_epoch(r.get("decided_at"))
                            ),
                        )
                    )
                    req_cnt += 1
                await db.commit()
            summary["access_requests_imported"] = req_cnt

            # 5. Ingest telemetry JSONLs, samples, and datasets
            summary["telemetry"] = await ingest_telemetry_dir(db, settings)
            summary["samples"] = await sync_samples_dir(db, settings)
            summary["datasets"] = await import_legacy_datasets(db, settings, actor="legacy_migration")

        return summary
    finally:
        await engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(description="Migrate legacy v2 MaaPetit Telemetry files to PostgreSQL.")
    parser.add_argument("--config", default="", help="Optional path to config.json")
    parser.add_argument("--create-tables", action="store_true", help="Create missing tables directly (dev/test helper)")
    args = parser.parse_args()

    settings = load_settings(args.config or None)
    res = asyncio.run(run_migration(settings, create_tables=args.create_tables))
    print(json.dumps(res, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
