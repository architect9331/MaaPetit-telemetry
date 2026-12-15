"""GitHub identity resolution, user upsert, sessions, and signed download links."""

from __future__ import annotations

import time
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.rbac import (
    ASSIGNABLE_TIERS,
    permissions_for_tier,
    tier_meta,
)
from app.core.security import (
    PURPOSE_DOWNLOAD,
    PURPOSE_SESSION,
    sign_token,
    verify_token,
)
from app.db.base import utcnow
from app.db.models import AccessRoster, BlockedUser, User
from app.services.auth_core import (
    DOWNLOAD_SIG_TTL_SECONDS,
    SESSION_TTL_SECONDS,
    _find_identity_row,
    _identity_for_login,
    _one_or_first,
    _rename_identity_rows,
    record_audit,
    sync_identity_columns,
)


async def resolve_user_access(
    db: AsyncSession,
    settings: Settings,
    login: str,
    *,
    github_id: int | None = None,
) -> tuple[bool, str]:
    norm = str(login or "").strip().lower()
    if not norm:
        return False, "unauthenticated"
    if norm in settings.normalized_owners:
        return True, "owner"
    gh_id = await _identity_for_login(db, norm, github_id)
    blocked = await _find_identity_row(db, BlockedUser, norm, gh_id)
    if blocked is not None:
        return False, "blocked"
    roster = await _find_identity_row(db, AccessRoster, norm, gh_id)
    if roster is not None and roster.tier in ASSIGNABLE_TIERS:
        return True, roster.tier
    return False, "not_in_allowlist"


class GitHubIdentityConflictError(HTTPException):
    """Raised when a login resolves to a user row owned by a different GitHub account.

    Subclasses `HTTPException` so an uncaught conflict surfaces as a 403 from the
    OAuth callback instead of a 500.
    """

    def __init__(self, detail: str) -> None:
        super().__init__(status_code=status.HTTP_403_FORBIDDEN, detail=detail)


async def upsert_github_user(db: AsyncSession, profile: dict[str, Any]) -> User:
    login = str(profile.get("login") or "").strip().lower()
    gh_id = profile.get("github_id")
    now = utcnow()

    user: User | None = None
    if gh_id is not None:
        user = await _one_or_first(db, select(User).where(User.github_id == int(gh_id)))
    if user is None:
        user = await _one_or_first(db, select(User).where(User.login == login))
    previous_login = str(user.login or "").strip().lower() if user is not None else ""

    if user is None:
        user = User(
            github_id=int(gh_id) if gh_id is not None else None,
            login=login,
            display_name=str(profile.get("name") or login)[:160],
            avatar_url=str(profile.get("avatar_url") or "")[:512],
            profile_url=str(profile.get("profile_url") or f"https://github.com/{login}")[:512],
            email=str(profile.get("email") or "")[:255],
            last_login_at=now,
        )
        db.add(user)
    else:
        # A login match must never re-bind an account that belongs to a different,
        # immutable GitHub identity: that is exactly how a renamed high-privilege
        # member's login gets squatted by another account.
        if gh_id is not None:
            existing_gh_id = int(user.github_id) if user.github_id is not None else None
            if existing_gh_id is not None and existing_gh_id != int(gh_id):
                await record_audit(
                    db,
                    actor=login,
                    actor_tier="",
                    category="rbac",
                    action="github_identity_conflict",
                    target=login,
                    detail={
                        "session_github_id": int(gh_id),
                        "stored_github_id": existing_gh_id,
                        "stored_login": user.login,
                    },
                    commit=True,
                )
                raise GitHubIdentityConflictError(
                    f"login '{login}' is already bound to github_id {existing_gh_id}"
                )
            user.github_id = int(gh_id)
        if gh_id is not None and user.login != login:
            conflict = await _one_or_first(
                db,
                select(User).where(User.login == login, User.id != user.id),
            )
            if conflict is not None:
                await record_audit(
                    db,
                    actor=login,
                    actor_tier="",
                    category="rbac",
                    action="github_login_conflict",
                    target=login,
                    detail={
                        "session_github_id": int(gh_id),
                        "conflicting_user_id": int(conflict.id) if conflict.id is not None else 0,
                        "conflicting_github_id": int(conflict.github_id) if conflict.github_id is not None else None,
                    },
                    commit=True,
                )
                raise GitHubIdentityConflictError(
                    f"login '{login}' is already used by another user account"
                )
        user.login = login
        user.display_name = str(profile.get("name") or user.display_name or login)[:160]
        user.avatar_url = str(profile.get("avatar_url") or user.avatar_url or "")[:512]
        user.profile_url = str(profile.get("profile_url") or user.profile_url or "")[:512]
        user.email = str(profile.get("email") or user.email or "")[:255]
        user.last_login_at = now
    # Pin the immutable identity onto any legacy login-only ledger rows so a later
    # rename cannot orphan them, then let them follow the rename.
    await db.flush()
    if gh_id is not None:
        if previous_login and previous_login != login:
            # Legacy rows still keyed by the abandoned login belong to this identity;
            # pin them before the old login can be recycled by another account.
            await sync_identity_columns(db, previous_login, int(gh_id))
        await sync_identity_columns(db, login, int(gh_id))
        await _rename_identity_rows(db, int(gh_id), login)
    await db.commit()
    await db.refresh(user)
    return user


def issue_session_token(settings: Settings, user_info: dict[str, Any], tier: str) -> str:
    now = int(time.time())
    payload = {
        "login": str(user_info["login"]).lower(),
        "name": str(user_info.get("name") or user_info["login"]),
        "avatar_url": str(user_info.get("avatar_url") or ""),
        "tier": tier,
        "iat": now,
        "exp": now + SESSION_TTL_SECONDS,
    }
    gh_id = user_info.get("github_id")
    if gh_id is not None:
        try:
            payload["ghid"] = int(gh_id)
        except (TypeError, ValueError):
            pass
    return sign_token(settings.session_secret, payload, purpose=PURPOSE_SESSION)


async def build_user_context(
    db: AsyncSession,
    settings: Settings,
    *,
    login: str,
    name: str = "",
    avatar_url: str = "",
    token_scopes: list[str] | None = None,
    token_id: str = "",
    allowed_datasets: list[str] | None = None,
    github_id: int | None = None,
) -> dict[str, Any] | None:
    ok, live_tier = await resolve_user_access(db, settings, login, github_id=github_id)
    if not ok:
        return None
    norm = str(login).strip().lower()
    gh_id = await _identity_for_login(db, norm, github_id)
    user_row = None
    if gh_id is not None:
        user_row = await _one_or_first(db, select(User).where(User.github_id == int(gh_id)))
    if user_row is None:
        user_row = await _one_or_first(db, select(User).where(User.login == norm))
    if user_row is not None and user_row.login:
        # A session issued before a rename carries the old login + stable gh id.
        # Surface the account's current login so subsequent login-keyed operations
        # still address the renamed member instead of missing their token/request rows.
        norm = user_row.login
    meta = tier_meta(live_tier)
    resolved_avatar = avatar_url or (user_row.avatar_url if user_row else "")
    resolved_name = name or (user_row.display_name if user_row else "") or norm
    return {
        "login": norm,
        "github_id": gh_id,
        "name": resolved_name,
        "avatar_url": resolved_avatar,
        "role": live_tier,
        "tier": live_tier,
        "tier_rank": meta["rank"],
        "tier_code": meta["code"],
        "tier_label": meta["label"],
        "is_admin": live_tier == "owner",
        "permissions": permissions_for_tier(live_tier),
        "token_scopes": token_scopes or ["read", "annotate", "ui"],
        "token_id": token_id,
        "allowed_datasets": [str(x).strip() for x in (allowed_datasets or []) if str(x).strip()],
    }


def issue_download_sig(
    settings: Settings,
    *,
    kind: str,
    target: str,
    login: str,
    entry: str = "",
    token_id: str = "",
) -> str:
    payload: dict[str, Any] = {
        "k": kind,
        "t": target,
        "u": login,
        "exp": int(time.time()) + DOWNLOAD_SIG_TTL_SECONDS,
    }
    if entry:
        payload["e"] = entry
    if token_id:
        payload["tid"] = token_id
    return sign_token(settings.session_secret, payload, purpose=PURPOSE_DOWNLOAD)


def verify_download_sig(settings: Settings, sig: str) -> dict[str, Any] | None:
    data = verify_token(settings.session_secret, sig, purpose=PURPOSE_DOWNLOAD)
    if not data or not data.get("k") or not data.get("t"):
        return None
    return data
