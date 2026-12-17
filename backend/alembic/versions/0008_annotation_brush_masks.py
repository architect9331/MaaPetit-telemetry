"""annotation_brush_masks

Adds the additive ``annotations.brush_masks`` JSONB column for semantic
segmentation brush masks. Existing annotations receive an empty list.

Revision ID: 0008_annotation_brush_masks
Revises: 0007_identity_unique_github_id
Create Date: 2026-12-17 12:00:00.000000
"""

from __future__ import annotations

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "0008_annotation_brush_masks"
down_revision = "0007_identity_unique_github_id"
branch_labels = None
depends_on = None

JSONBType = sa.JSON().with_variant(postgresql.JSONB(astext_type=sa.Text()), "postgresql")


def upgrade() -> None:
    with op.batch_alter_table("annotations", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column("brush_masks", JSONBType, nullable=False, server_default="[]")
        )


def downgrade() -> None:
    with op.batch_alter_table("annotations", schema=None) as batch_op:
        batch_op.drop_column("brush_masks")
