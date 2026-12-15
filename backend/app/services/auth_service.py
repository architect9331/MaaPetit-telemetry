"""Compatibility facade for the auth service split.

The implementation is organized by responsibility into sibling modules:

* ``auth_core``       -- shared constants, audit helper, identity resolution,
                         token ownership/revocation filters, and ledger sync.
* ``auth_identity``   -- GitHub identity/session context and signed downloads.
* ``auth_auto_grant`` -- repo access policy, candidate import, and auto-onboarding.
* ``auth_rbac``       -- roster mutations and the admin roster snapshot.
* ``auth_mcp``        -- MCP token policy, issue/update/rotate/revoke/verify.
* ``auth_requests``   -- access tier upgrade requests and review.
* ``auth_deps``       -- FastAPI authentication dependencies.

Existing imports from ``app.services.auth_service`` keep working through these
re-exports.
"""

from __future__ import annotations

import logging

from app.services.auth_auto_grant import (
    _candidate_tier_and_note,
    auto_grant_repo_developer_if_eligible,
    get_repo_access_policy,
    import_candidates_recommended,
    update_repo_access_policy,
)
from app.services.auth_core import (
    CANDIDATE_REFRESH_SECONDS,
    DEFAULT_MCP_POLICY,
    DOWNLOAD_SIG_TTL_SECONDS,
    MAX_ACTIVE_TOKENS_PER_USER,
    SESSION_COOKIE,
    SESSION_TTL_SECONDS,
    STATE_COOKIE,
    _as_utc,
    _find_identity_row,
    _identity_for_login,
    _identity_for_roster_mutation,
    _identity_owned_by,
    _is_stale,
    _one_or_first,
    _rename_identity_rows,
    _revocation_filter,
    _revoke_tokens_for_identity,
    _token_owner_filter,
    record_audit,
    sync_identity_columns,
)
from app.services.auth_deps import (
    _dev_bypass_login,
    get_current_user,
    get_mcp_user,
    get_optional_user,
    require_permission,
    require_tier,
)
from app.services.auth_identity import (
    GitHubIdentityConflictError,
    build_user_context,
    issue_download_sig,
    issue_session_token,
    resolve_user_access,
    upsert_github_user,
    verify_download_sig,
)
from app.services.auth_mcp import (
    _clean_allowed_datasets,
    _token_dict,
    _token_status,
    create_mcp_token,
    get_mcp_policy,
    list_mcp_tokens,
    revoke_mcp_token,
    revoke_user_mcp_tokens,
    rotate_mcp_token,
    update_mcp_policy,
    update_mcp_token,
    verify_mcp_bearer_token,
)
from app.services.auth_rbac import (
    get_roster_snapshot,
    mutate_roster,
)
from app.services.auth_requests import (
    _req_dict,
    create_access_request,
    list_access_requests,
    review_access_request,
)

logger = logging.getLogger(__name__)

__all__ = [
    "CANDIDATE_REFRESH_SECONDS",
    "DEFAULT_MCP_POLICY",
    "DOWNLOAD_SIG_TTL_SECONDS",
    "GitHubIdentityConflictError",
    "MAX_ACTIVE_TOKENS_PER_USER",
    "SESSION_COOKIE",
    "SESSION_TTL_SECONDS",
    "STATE_COOKIE",
    "_as_utc",
    "_candidate_tier_and_note",
    "_clean_allowed_datasets",
    "_dev_bypass_login",
    "_find_identity_row",
    "_identity_for_login",
    "_identity_for_roster_mutation",
    "_identity_owned_by",
    "_is_stale",
    "_one_or_first",
    "_rename_identity_rows",
    "_req_dict",
    "_revocation_filter",
    "_revoke_tokens_for_identity",
    "_token_dict",
    "_token_owner_filter",
    "_token_status",
    "auto_grant_repo_developer_if_eligible",
    "build_user_context",
    "create_access_request",
    "create_mcp_token",
    "get_current_user",
    "get_mcp_policy",
    "get_mcp_user",
    "get_optional_user",
    "get_repo_access_policy",
    "get_roster_snapshot",
    "import_candidates_recommended",
    "issue_download_sig",
    "issue_session_token",
    "list_access_requests",
    "list_mcp_tokens",
    "mutate_roster",
    "record_audit",
    "require_permission",
    "require_tier",
    "resolve_user_access",
    "review_access_request",
    "revoke_mcp_token",
    "revoke_user_mcp_tokens",
    "rotate_mcp_token",
    "sync_identity_columns",
    "update_mcp_policy",
    "update_mcp_token",
    "update_repo_access_policy",
    "upsert_github_user",
    "verify_download_sig",
    "verify_mcp_bearer_token",
]
