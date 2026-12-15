"""Application configuration supporting JSON config file + MP_* env overrides."""

from __future__ import annotations

import json
import logging
import os
import secrets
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
})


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

    @property
    def normalized_owners(self) -> set[str]:
        return {str(x).strip().lower() for x in self.owner_logins if str(x).strip()}

    @property
    def normalized_origin(self) -> str:
        return self.public_origin.rstrip("/")

    @property
    def is_local_origin(self) -> bool:
        host = (urlsplit(self.normalized_origin).hostname or "").strip().lower()
        return host in ("127.0.0.1", "localhost", "::1", "0.0.0.0", "testserver")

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
        secret = (self.session_secret or "").strip()
        if not secret or secret in INSECURE_SESSION_SECRETS or secret.startswith("dev-insecure"):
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

    # Explicit MP_* environment variables win over JSON file values.
    env_overrides = Settings()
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
        merged["session_secret"] = secrets.token_urlsafe(48)
        logger.warning(
            "MP_SESSION_SECRET is unset or an insecure placeholder; generated an ephemeral "
            "random secret. Set MP_SESSION_SECRET explicitly in production."
        )
    return Settings(**merged)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return load_settings()
