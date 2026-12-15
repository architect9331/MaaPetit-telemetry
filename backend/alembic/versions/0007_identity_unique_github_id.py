"""identity_unique_github_id

Makes `github_id` a real unique identity for the RBAC ledgers: collapses the
duplicate rows a re-imported renamed member could produce, then adds partial
unique indexes (`WHERE github_id IS NOT NULL`) on `access_roster` and
`blocked_users`, so the database itself refuses a second row for one GitHub
account. Legacy login-only rows (github_id IS NULL) stay unconstrained.

Revision ID: 0007_identity_unique_github_id
Revises: 0006_auth_identity_hardening
Create Date: 2026-12-16 12:00:00.000000
"""

from __future__ import annotations

from alembic import context, op
import sqlalchemy as sa

revision = "0007_identity_unique_github_id"
down_revision = "0006_auth_identity_hardening"
branch_labels = None
depends_on = None

# (table, index name)
DEDUPE_TABLES: tuple[tuple[str, str], ...] = (
    ("access_roster", "uq_access_roster_github_id"),
    ("blocked_users", "uq_blocked_users_github_id"),
)

# Frozen copy of the tier ranking, so this migration stays self-contained: it must
# keep meaning the same thing even if `app.core.rbac` is edited later.
_TIER_RANK: dict[str, int] = {"contributor": 1, "core": 2, "maintainer": 3, "owner": 4}


def _dedupe(bind: sa.engine.Connection, table: str) -> int:
    """Delete every row but one per github_id, keeping the highest tier (then newest login)."""
    columns = "login, github_id, tier" if table == "access_roster" else "login, github_id"
    rows = bind.execute(sa.text(f"SELECT {columns} FROM {table} ORDER BY login")).fetchall()

    winners: dict[int, tuple[str, int]] = {}
    for row in rows:
        login, gh_id = str(row[0]), row[1]
        if gh_id is None:
            continue
        rank = _TIER_RANK.get(str(row[2]).strip().lower(), 0) if len(row) > 2 else 0
        prev = winners.get(int(gh_id))
        if prev is None or rank >= prev[1]:
            winners[int(gh_id)] = (login, rank)

    removed = 0
    for row in rows:
        login, gh_id = str(row[0]), row[1]
        if gh_id is None:
            continue
        winner, _rank = winners[int(gh_id)]
        if login == winner:
            continue
        bind.execute(sa.text(f"DELETE FROM {table} WHERE login = :login"), {"login": login})
        removed += 1
    return removed


def upgrade() -> None:
    if not context.is_offline_mode():
        bind = op.get_bind()
        for table, _index in DEDUPE_TABLES:
            _dedupe(bind, table)

    for table, index in DEDUPE_TABLES:
        op.create_index(
            index,
            table,
            ["github_id"],
            unique=True,
            sqlite_where=sa.text("github_id IS NOT NULL"),
            postgresql_where=sa.text("github_id IS NOT NULL"),
        )


def downgrade() -> None:
    for table, index in DEDUPE_TABLES:
        op.drop_index(index, table_name=table)
