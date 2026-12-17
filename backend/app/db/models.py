"""Normalized PostgreSQL 16 + SQLite-portable ORM models for MaaPetit Telemetry v3."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, JSONBType, utcnow


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    github_id: Mapped[int | None] = mapped_column(BigInteger, unique=True, nullable=True, index=True)
    login: Mapped[str] = mapped_column(String(80), unique=True, nullable=False, index=True)
    display_name: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    avatar_url: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    profile_url: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    email: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class GitHubCandidate(Base):
    __tablename__ = "github_candidates"

    login: Mapped[str] = mapped_column(String(80), primary_key=True)
    github_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    avatar_url: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    is_contributor: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_collaborator: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    repo_role: Mapped[str] = mapped_column(String(32), default="", nullable=False)
    is_pr_author: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    contributions: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    synced_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class OfficialRelease(Base):
    __tablename__ = "official_releases"

    version: Mapped[str] = mapped_column(String(80), primary_key=True)
    tag_name: Mapped[str] = mapped_column(String(100), default="", nullable=False)
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    is_prerelease: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    source: Mapped[str] = mapped_column(String(20), default="seed", nullable=False)
    synced_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class AccessRoster(Base):
    __tablename__ = "access_roster"
    __table_args__ = (
        # One ledger row per immutable GitHub identity. Legacy rows created before v3.1
        # have github_id = NULL and are excluded from the constraint, so login-only rows
        # still coexist during the migration window -- but a second row claiming the
        # same github_id is rejected by the database itself, not just by application code.
        Index(
            "uq_access_roster_github_id",
            "github_id",
            unique=True,
            sqlite_where=text("github_id IS NOT NULL"),
            postgresql_where=text("github_id IS NOT NULL"),
        ),
    )

    login: Mapped[str] = mapped_column(String(80), primary_key=True)
    # Immutable GitHub identity. NULL only for historical rows created before v3.1;
    # such rows fall back to login matching during the migration window.
    github_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True, index=True)
    tier: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    note: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    added_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class BlockedUser(Base):
    __tablename__ = "blocked_users"
    __table_args__ = (
        # A block follows the github_id, so it must be unique per identity too.
        Index(
            "uq_blocked_users_github_id",
            "github_id",
            unique=True,
            sqlite_where=text("github_id IS NOT NULL"),
            postgresql_where=text("github_id IS NOT NULL"),
        ),
    )

    login: Mapped[str] = mapped_column(String(80), primary_key=True)
    # Immutable GitHub identity so a rename cannot bypass a block.
    github_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True, index=True)
    reason: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    blocked_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class McpToken(Base):
    __tablename__ = "mcp_tokens"

    id: Mapped[str] = mapped_column(String(16), primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    prefix: Mapped[str] = mapped_column(String(32), nullable=False)
    login: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    github_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True, index=True)
    label: Mapped[str] = mapped_column(String(80), default="Coding Agent", nullable=False)
    scopes: Mapped[list[str]] = mapped_column(JSONBType, default=lambda: ["telemetry:read"], nullable=False)
    allowed_datasets: Mapped[list[str]] = mapped_column(JSONBType, default=list, nullable=False)
    is_disabled: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # Set when an Owner/administrator disables the token; the token owner may not clear it.
    disabled_by_admin: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # Set when an administrator narrows scopes / allowed_datasets; the owner may not widen again.
    admin_locked: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    call_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    last_tool: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class AccessRequest(Base):
    __tablename__ = "access_requests"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    login: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    github_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True, index=True)
    current_tier: Mapped[str] = mapped_column(String(32), nullable=False)
    requested_tier: Mapped[str] = mapped_column(String(32), nullable=False)
    reason: Mapped[str] = mapped_column(Text, default="", nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False, index=True)
    reviewed_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    review_note: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class AuditLog(Base):
    __tablename__ = "audit_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False, index=True)
    actor: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    actor_tier: Mapped[str] = mapped_column(String(32), default="", nullable=False)
    category: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    action: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    target: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    detail: Mapped[dict[str, Any]] = mapped_column(JSONBType, default=dict, nullable=False)


class TelemetryIngestCheckpoint(Base):
    __tablename__ = "telemetry_ingest_checkpoints"

    filename: Mapped[str] = mapped_column(String(255), primary_key=True)
    byte_offset: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    line_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class TelemetryEvent(Base):
    __tablename__ = "telemetry_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    day_bucket: Mapped[str] = mapped_column(String(10), nullable=False, index=True)
    kind: Mapped[str] = mapped_column(String(40), nullable=False, index=True)
    version: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    client_anon_hash: Mapped[str] = mapped_column(String(32), default="", nullable=False)
    action: Mapped[str] = mapped_column(String(120), default="", nullable=False, index=True)
    outcome: Mapped[str] = mapped_column(String(32), default="", nullable=False, index=True)
    duration_s: Mapped[float | None] = mapped_column(Float, nullable=True)
    stop_reason: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    data: Mapped[dict[str, Any]] = mapped_column(JSONBType, default=dict, nullable=False)


class CatalogOverride(Base):
    __tablename__ = "catalog_overrides"

    section: Mapped[str] = mapped_column(String(64), primary_key=True)
    key: Mapped[str] = mapped_column(String(120), primary_key=True)
    value: Mapped[Any] = mapped_column(JSONBType, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class RawSample(Base):
    __tablename__ = "raw_samples"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    token: Mapped[str] = mapped_column(String(32), unique=True, nullable=False, index=True)
    rel_path: Mapped[str] = mapped_column(String(512), unique=True, nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    phash: Mapped[str] = mapped_column(String(16), default="", nullable=False, index=True)
    width: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    height: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    size_bytes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    scene: Mapped[str] = mapped_column(String(64), default="other", nullable=False, index=True)
    event: Mapped[str] = mapped_column(String(64), default="", nullable=False, index=True)
    lighting: Mapped[str] = mapped_column(String(64), default="unknown", nullable=False, index=True)
    version: Mapped[str] = mapped_column(String(80), default="", nullable=False, index=True)
    captured_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    meta: Mapped[dict[str, Any]] = mapped_column(JSONBType, default=dict, nullable=False)
    triage_status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False, index=True)
    triage_source: Mapped[str] = mapped_column(String(24), default="", nullable=False)
    triage_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    triage_note: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    triage_confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    triaged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class Dataset(Base):
    __tablename__ = "datasets"

    id: Mapped[str] = mapped_column(String(48), primary_key=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str] = mapped_column(Text, default="", nullable=False)
    task_type: Mapped[str] = mapped_column(String(16), default="yolo", nullable=False)
    classes: Mapped[list[dict[str, Any]]] = mapped_column(JSONBType, default=list, nullable=False)
    classes_version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    default_split_ratios: Mapped[dict[str, float]] = mapped_column(
        JSONBType,
        default=lambda: {"train": 0.8, "val": 0.15, "test": 0.05},
        nullable=False,
    )
    created_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class DatasetItem(Base):
    __tablename__ = "dataset_items"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    dataset_id: Mapped[str] = mapped_column(ForeignKey("datasets.id", ondelete="CASCADE"), nullable=False, index=True)
    sample_id: Mapped[int | None] = mapped_column(
        ForeignKey("raw_samples.id", ondelete="SET NULL"), nullable=True, index=True
    )
    token: Mapped[str] = mapped_column(String(32), unique=True, nullable=False, index=True)
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    rel_image_path: Mapped[str] = mapped_column(String(512), nullable=False)
    sha256: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    width: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    height: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    split: Mapped[str] = mapped_column(String(32), default="train", nullable=False, index=True)
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False, index=True)
    lock_owner: Mapped[str] = mapped_column(String(80), default="", nullable=False, index=True)
    lock_session_id: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    lock_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    current_annotation_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    annotation_version: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    review_note: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    reviewed_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False)


class Annotation(Base):
    __tablename__ = "annotations"
    __table_args__ = (UniqueConstraint("item_id", "version", name="uq_annotation_item_version"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    item_id: Mapped[int] = mapped_column(ForeignKey("dataset_items.id", ondelete="CASCADE"), nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    source: Mapped[str] = mapped_column(String(24), default="human", nullable=False)
    model_hint: Mapped[str] = mapped_column(String(120), default="", nullable=False)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    author: Mapped[str] = mapped_column(String(80), nullable=False)
    boxes: Mapped[list[dict[str, Any]]] = mapped_column(JSONBType, default=list, nullable=False)
    polygons: Mapped[list[dict[str, Any]]] = mapped_column(JSONBType, default=list, nullable=False)
    brush_masks: Mapped[list[dict[str, Any]]] = mapped_column(JSONBType, default=list, nullable=False)
    mask_rel_path: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    mask_token: Mapped[str] = mapped_column(String(22), default="", nullable=False, index=True)
    note: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class DatasetRelease(Base):
    __tablename__ = "dataset_releases"
    __table_args__ = (UniqueConstraint("dataset_id", "version_tag", name="uq_dataset_release_tag"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    dataset_id: Mapped[str] = mapped_column(ForeignKey("datasets.id", ondelete="CASCADE"), nullable=False, index=True)
    version_tag: Mapped[str] = mapped_column(String(64), nullable=False)
    item_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    split_counts: Mapped[dict[str, int]] = mapped_column(JSONBType, default=dict, nullable=False)
    zip_filename: Mapped[str] = mapped_column(String(255), default="", nullable=False)
    zip_rel_path: Mapped[str] = mapped_column(String(512), default="", nullable=False)
    zip_sha256: Mapped[str] = mapped_column(String(64), default="", nullable=False)
    zip_size_bytes: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    status: Mapped[str] = mapped_column(String(24), default="ready", nullable=False)
    error_message: Mapped[str] = mapped_column(Text, default="", nullable=False)
    created_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)


class BackgroundJob(Base):
    __tablename__ = "background_jobs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    job_type: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    status: Mapped[str] = mapped_column(String(24), default="pending", nullable=False, index=True)
    payload: Mapped[dict[str, Any]] = mapped_column(JSONBType, default=dict, nullable=False)
    result: Mapped[dict[str, Any]] = mapped_column(JSONBType, default=dict, nullable=False)
    error: Mapped[str] = mapped_column(Text, default="", nullable=False)
    triggered_by: Mapped[str] = mapped_column(String(80), default="", nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
