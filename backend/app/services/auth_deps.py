"""FastAPI authentication dependencies and dev-bypass handling."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.rbac import TIERS, permissions_for_tier, tier_meta
from app.core.security import PURPOSE_SESSION, verify_token
from app.db.session import get_db
from app.core.scopes import normalize_requested_scopes
from app.services.auth_core import SESSION_COOKIE
from app.services.auth_identity import build_user_context
from app.services.auth_mcp import verify_mcp_bearer_token

logger = logging.getLogger(__name__)


# ------------------------------------------------------------------ #
# FastAPI dependencies
# ------------------------------------------------------------------ #
def _dev_bypass_login(settings: Settings) -> str:
    """Return the configured dev-bypass login, or "" when the bypass must stay off.

    The bypass authenticates without GitHub, so it is only honoured for a
    loopback/public-origin deployment. Exposing it behind a real https domain
    would let anyone impersonate the configured account.
    """
    login = settings.dev_bypass_login.strip().lower()
    if not login:
        return ""
    if not settings.is_local_origin:
        logger.warning(
            "dev_bypass_login is configured but public_origin=%r is not local; bypass disabled.",
            settings.normalized_origin,
        )
        return ""
    return login


async def get_optional_user(
    request: Request,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any] | None:
    cookie_tok = request.cookies.get(SESSION_COOKIE, "")
    if cookie_tok:
        payload = verify_token(settings.session_secret, cookie_tok, purpose=PURPOSE_SESSION)
        if payload and payload.get("login"):
            ctx = await build_user_context(
                db,
                settings,
                login=str(payload["login"]),
                name=str(payload.get("name") or ""),
                avatar_url=str(payload.get("avatar_url") or ""),
                github_id=payload.get("ghid"),
            )
            if ctx is not None:
                return ctx

    bypass_login = _dev_bypass_login(settings)
    if bypass_login:
        tier = settings.dev_bypass_tier.strip().lower()
        if tier not in TIERS:
            # Fail closed: an unrecognized tier must never silently become Owner.
            logger.warning(
                "dev_bypass_tier=%r is not a valid tier; disabling dev_bypass_login.",
                settings.dev_bypass_tier,
            )
            return None
        meta = tier_meta(tier)
        return {
            "login": bypass_login,
            "github_id": None,
            "name": bypass_login,
            "avatar_url": "",
            "role": tier,
            "tier": tier,
            "tier_rank": meta["rank"],
            "tier_code": meta["code"],
            "tier_label": meta["label"],
            "is_admin": tier == "owner",
            "permissions": permissions_for_tier(tier),
            "token_scopes": ["read", "annotate", "ui"],
        }
    return None


async def get_current_user(user: dict[str, Any] | None = Depends(get_optional_user)) -> dict[str, Any]:
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="unauthorized")
    return user


def require_tier(min_rank: int):
    async def _dep(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
        if int(user["tier_rank"]) < min_rank:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="forbidden")
        return user

    return _dep


def require_permission(perm: str):
    async def _dep(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
        if not user.get("permissions", {}).get(perm):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=f"missing_permission:{perm}")
        return user

    return _dep


async def get_mcp_user(
    request: Request,
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    auth_hdr = request.headers.get("Authorization", "").strip()
    scheme, _, rest = auth_hdr.partition(" ")
    if scheme.lower() != "bearer" or not rest.strip():
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="missing_bearer_token")
    raw_tok = rest.strip()
    verified = await verify_mcp_bearer_token(db, raw_tok)
    if verified is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid_or_revoked_mcp_token")
    login, scopes, token_id, allowed_datasets, token_gh_id = verified
    ctx = await build_user_context(
        db,
        settings,
        login=login,
        token_scopes=scopes,
        token_id=token_id,
        allowed_datasets=allowed_datasets,
        github_id=token_gh_id,
    )
    if ctx is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="access_revoked_or_blocked")
    # Re-check the token's scopes against the member's *live* tier on every call:
    # a downgrade must immediately pare back scopes that the new rank cannot hold.
    live_rank = int(ctx["tier_rank"])
    narrowed = normalize_requested_scopes(list(scopes or []), rank=live_rank)
    # Fail closed: if the member's live tier can no longer hold any scope this
    # token was granted, keep the narrowed (possibly empty) set. Falling back to
    # ["telemetry:read"] here would silently grant a scope the token never had.
    ctx["token_scopes"] = narrowed
    ctx["scopes_narrowed"] = set(narrowed) != set(scopes or [])
    return ctx
