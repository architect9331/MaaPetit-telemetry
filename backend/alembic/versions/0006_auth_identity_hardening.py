"""auth_identity_hardening

Adds immutable `github_id` identity columns to the RBAC/MCP tables, admin-owned
token guard flags, and missing indexes on `dataset_items`.

Revision ID: 0006_auth_identity_hardening
Revises: 0005_annotation_mask_token
Create Date: 2026-12-16 09:00:00.000000
"""

from __future__ import annotations

from alembic import context, op
import sqlalchemy as sa

revision = "0006_auth_identity_hardening"
down_revision = "0005_annotation_mask_token"
branch_labels = None
depends_on = None

IDENTITY_TABLES: tuple[str, ...] = (
    "access_roster",
    "blocked_users",
    "mcp_tokens",
    "access_requests",
)


def upgrade() -> None:
    for table in IDENTITY_TABLES:
        with op.batch_alter_table(table, schema=None) as batch_op:
            batch_op.add_column(sa.Column("github_id", sa.BigInteger(), nullable=True))
            batch_op.create_index(batch_op.f(f"ix_{table}_github_id"), ["github_id"], unique=False)

    with op.batch_alter_table("mcp_tokens", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column("disabled_by_admin", sa.Boolean(), nullable=False, server_default=sa.false())
        )
        batch_op.add_column(
            sa.Column("admin_locked", sa.Boolean(), nullable=False, server_default=sa.false())
        )

    with op.batch_alter_table("dataset_items", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_dataset_items_sample_id"), ["sample_id"], unique=False)
        batch_op.create_index(batch_op.f("ix_dataset_items_lock_owner"), ["lock_owner"], unique=False)

    # Backfill github_id for rows whose login already maps to a known GitHub user.
    if not context.is_offline_mode():
        bind = op.get_bind()
        rows = bind.execute(
            sa.text("SELECT login, github_id FROM users WHERE github_id IS NOT NULL")
        ).fetchall()
        for login, gh_id in rows:
            norm = str(login or "").strip().lower()
            if not norm or gh_id is None:
                continue
            for table in IDENTITY_TABLES:
                bind.execute(
                    sa.text(
                        f"UPDATE {table} SET github_id = :gh_id "
                        f"WHERE login = :login AND github_id IS NULL"
                    ),
                    {"gh_id": int(gh_id), "login": norm},
                )


def downgrade() -> None:
    with op.batch_alter_table("dataset_items", schema=None) as batch_op:
        batch_op.drop_index(batch_op.f("ix_dataset_items_lock_owner"))
        batch_op.drop_index(batch_op.f("ix_dataset_items_sample_id"))

    with op.batch_alter_table("mcp_tokens", schema=None) as batch_op:
        batch_op.drop_column("admin_locked")
        batch_op.drop_column("disabled_by_admin")

    for table in IDENTITY_TABLES:
        with op.batch_alter_table(table, schema=None) as batch_op:
            batch_op.drop_index(batch_op.f(f"ix_{table}_github_id"))
            batch_op.drop_column("github_id")
