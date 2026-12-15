"""Application configuration supporting JSON config file + MP_* env overrides."""

from __future__ import annotations

import json
import logging
import os
import secrets
from contextvars import ContextVar
from functools import lru_cache
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger(__name__)

# Publicly known placeholder secrets must never be accepted as a real signing key.
INSECURE_SESSION_SECRETS = frozenset({
    "dev-insecure-session-secret-change-in-prod",
    "replace-with-64-hex-random-secret",
    "change-me",
    "changeme",
    "replace-me",
    "change-this-secret",
})

# When probing MP_* env overrides, keep the raw session_secret so placeholder
# values are not silently replaced with a random one before validation.
_RAW_SECRET_PROBE: ContextVar[bool] = ContextVar("_RAW_SECRET_PROBE", default=False)

_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "testserver"})


def _is_local_origin(origin: str) -> bool:
    host = (urlsplit(str(origin or "").rstrip("/")).hostname or "").strip().lower()
    return host in _LOCAL_HOSTS


class FeedbackConfig(BaseModel):
    base_url: str = ""
    admin_token: str = ""
    config_path: str = ""
    mock_file: str = ""


class GlitchTipConfig(BaseModel):
    host: str = "127.0.0.1"
    port: int = 8400
    host_header: str = ""
    org: str = ""
    project_id: int = 1
    token: str = ""


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="MP_",
        env_nested_delimiter="__",
        extra="ignore",
    )

    host: str = "127.0.0.1"
    port: int = 19426
    public_origin: str = "http://127.0.0.1:19426"
    database_url: str = "postgresql+asyncpg://maapetit:maapetit@127.0.0.1:5432/maapetit_telemetry"
    repo: str = "architect9331/MaaPetit"
    owner_logins: list[str] = Field(default_factory=list)
    extra_allowed_logins: list[str] = Field(default_factory=list)

    session_secret: str = ""
    github_client_id: str = ""
    github_client_secret: str = ""
    github_api_token: str = ""
    github_relay_url: str = ""
    github_relay_token: str = ""

    telemetry_dir: Path = Path("/var/lib/maapetit-telemetry/telemetry")
    samples_dir: Path = Path("/var/lib/maapetit-telemetry/coastal-samples")
    bundles_dir: Path = Path("/var/lib/maapetit-telemetry/files")
    datasets_dir: Path = Path("/var/lib/maapetit-telemetry/datasets")
    data_dir: Path = Path("/var/lib/maapetit-telemetry/state")
    static_dir: Path | None = None

    feedback: FeedbackConfig = Field(default_factory=FeedbackConfig)
    glitchtip: GlitchTipConfig = Field(default_factory=GlitchTipConfig)

    dev_bypass_login: str = ""
    dev_bypass_tier: str = "contributor"
    enable_network_sync: bool = True
    # Fail closed by default: repo developers are no longer auto-onboarded on
    # first login. An Owner must opt in via Settings or the
    # /api/admin/access `update_repo_policy` action.
    auto_grant_repo_developers: bool = False
    repo_core_min_contributions: int = 15
    annotation_lock_ttl_seconds: int = 180
    cors_origins: list[str] = Field(default_factory=list)

    # Background data pipeline: periodically ingest telemetry / samples and sync
    # official releases. The loop waits one interval before its first run so a
    # short-lived process (tests / CLI) never races a sync against startup.
    auto_sync_enabled: bool = True
    auto_sync_interval_minutes: int = 5
    auto_release_sync_minutes: int = 60

    # Runtime switches previously read directly from os.environ in main.py.
    enable_docs: bool | None = None
    heavy_concurrency: int = 2

    @property
    def normalized_owners(self) -> set[str]:
        return {str(x).strip().lower() for x in self.owner_logins if str(x).strip()}

    @property
    def normalized_origin(self) -> str:
        return self.public_origin.rstrip("/")

    @property
    def is_local_origin(self) -> bool:
        return _is_local_origin(self.normalized_origin)

    @field_validator("github_relay_url")
    @classmethod
    def _validate_relay_url(cls, value: str) -> str:
        raw = str(value or "").strip()
        if not raw:
            return ""
        parts = urlsplit(raw)
        host = (parts.hostname or "").lower()
        if parts.scheme == "https":
            return raw
        if parts.scheme == "http" and host in ("127.0.0.1", "localhost", "::1"):
            return raw
        raise ValueError("github_relay_url must use https:// (http:// is only allowed for localhost)")

    @model_validator(mode="after")
    def _ensure_session_secret(self) -> "Settings":
        if _RAW_SECRET_PROBE.get():
            return self
        secret = (self.session_secret or "").strip()
        insecure = secret in INSECURE_SESSION_SECRETS or secret.startswith("dev-insecure")
        if insecure and not _is_local_origin(self.public_origin):
            raise RuntimeError(
                "session_secret is an insecure placeholder for a non-local "
                f"public_origin ({self.public_origin}); refusing to start with a weak signing key. "
                "Set MP_SESSION_SECRET explicitly in production."
            )
        if not secret or insecure:
            generated = secrets.token_urlsafe(48)
            # Bypass pydantic __setattr__ so this does not mark session_secret as explicitly set.
            object.__setattr__(self, "session_secret", generated)
        return self


def load_settings(config_path: str | Path | None = None) -> Settings:
    """Load settings from optional JSON config file, overridden by MP_* environment variables."""
    cfg_file = config_path or os.environ.get("CONFIG_PATH", "")
    file_data: dict[str, Any] = {}
    if cfg_file:
        p = Path(cfg_file)
        if p.is_file():
            raw = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                file_data = raw
        else:
            logger.warning(
                "CONFIG_PATH points to a missing file (%s); falling back to built-in defaults "
                "and MP_* environment overrides.",
                p,
            )

    # Explicit MP_* environment variables win over JSON file values. Probe with
    # the raw secret so a placeholder in MP_SESSION_SECRET is detected below.
    probe_token = _RAW_SECRET_PROBE.set(True)
    try:
        env_overrides = Settings()
    finally:
        _RAW_SECRET_PROBE.reset(probe_token)
    env_set = env_overrides.model_fields_set
    merged = dict(file_data)
    for field_name in env_set:
        val = getattr(env_overrides, field_name)
        if isinstance(val, BaseModel) and isinstance(merged.get(field_name), dict):
            # Merge nested section overrides field-by-field instead of replacing the whole section.
            section = dict(merged[field_name])
            section.update(val.model_dump(exclude_unset=True))
            merged[field_name] = section
        else:
            merged[field_name] = val
    secret = str(merged.get("session_secret") or "").strip()
    if not secret or secret in INSECURE_SESSION_SECRETS or secret.startswith("dev-insecure"):
        origin = str(merged.get("public_origin") or "http://127.0.0.1:19426")
        if not _is_local_origin(origin):
            raise RuntimeError(
                "MP_SESSION_SECRET is unset or an insecure placeholder for a non-local "
                f"public_origin ({origin}); refusing to start with an ephemeral signing key. "
                "Set MP_SESSION_SECRET explicitly in production."
            )
        merged["session_secret"] = secrets.token_urlsafe(48)
        logger.warning(
            "MP_SESSION_SECRET is unset or an insecure placeholder; generated an ephemeral "
            "random secret for local development only. Set MP_SESSION_SECRET explicitly in production."
        )
    return Settings(**merged)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return load_settings()
