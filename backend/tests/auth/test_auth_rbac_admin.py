"""Tests for GitHub OAuth callback, 4-tier RBAC, Owner admin endpoints, and audit logs."""

from __future__ import annotations

import httpx
import pytest

from app.core.rbac import normalize_repo_role, suggest_tier_for_repo_member


@pytest.mark.asyncio
async def test_oauth_flow_and_rbac_matrix(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]

    # Unauthenticated -> 401
    r = await client.get("/api/me")
    assert r.status_code == 401

    # Start OAuth -> sets state cookie & redirects to GitHub
    r_login = await client.get("/auth/github/login", follow_redirects=False)
    assert r_login.status_code == 302
    assert "github.com/login/oauth/authorize" in r_login.headers["location"]
    state_cookie = r_login.cookies.get("mp_telemetry_oauth_state")
    assert state_cookie

    # Callback with valid code & state -> logs in alice_maint (L3)
    r_cb = await client.get(
        f"/auth/github/callback?code=abc&state={state_cookie}",
        cookies={"mp_telemetry_oauth_state": state_cookie},
        follow_redirects=False,
    )
    assert r_cb.status_code == 302
    assert r_cb.cookies.get("mp_telemetry_session")

    # Verify /api/me for each tier
    for login, tier, expected_rank in [
        ("carol_contrib", "contributor", 1),
        ("bob_core", "core", 2),
        ("alice_maint", "maintainer", 3),
        ("architect9331", "owner", 4),
    ]:
        me = await client.get("/api/me", cookies=cookie_for(login, tier))
        assert me.status_code == 200
        body = me.json()
        assert body["tier_rank"] == expected_rank

    # Non-owner blocked from /api/admin/*
    for login, tier in [("carol_contrib", "contributor"), ("bob_core", "core"), ("alice_maint", "maintainer")]:
        res = await client.get("/api/admin/access", cookies=cookie_for(login, tier))
        assert res.status_code == 403

    owner_cookies = cookie_for("architect9331", "owner")

    # Sync GitHub candidates and verify non-bot candidates appear
    r_sync = await client.post(
        "/api/admin/access",
        json={"action": "sync_candidates"},
        cookies=owner_cookies,
    )
    assert r_sync.status_code == 200
    cand_logins = {c["login"] for c in r_sync.json()["candidates"]}
    assert "new_contrib" in cand_logins
    assert "pr_helper" in cand_logins
    assert "dependabot[bot]" not in cand_logins

    # Approve candidate as L2, then block, then unblock
    r_add = await client.post(
        "/api/admin/access",
        json={"action": "set_tier", "login": "new_contrib", "tier": "core", "note": "promoted"},
        cookies=owner_cookies,
    )
    assert r_add.status_code == 200
    assert any(m["login"] == "new_contrib" and m["tier"] == "core" for m in r_add.json()["members"])

    r_blk = await client.post(
        "/api/admin/access",
        json={"action": "block", "login": "new_contrib", "note": "test block"},
        cookies=owner_cookies,
    )
    assert r_blk.status_code == 200
    assert "new_contrib" in r_blk.json()["blocked"]
    # Blocked user immediately loses /api/me access even with existing cookie
    assert (await client.get("/api/me", cookies=cookie_for("new_contrib", "core"))).status_code == 401


@pytest.mark.asyncio
async def test_access_requests_health_catalog_and_audit(test_env):
    client = test_env["client"]
    cookie_for = test_env["cookie_for"]
    l1_cookies = cookie_for("carol_contrib", "contributor")
    owner_cookies = cookie_for("architect9331", "owner")

    # L1 submits upgrade request
    r_req = await client.post(
        "/api/access-requests",
        json={"requested_tier": "maintainer", "reason": "Need dataset labeling access"},
        cookies=l1_cookies,
    )
    assert r_req.status_code == 201
    req_id = r_req.json()["request"]["id"]

    # Owner approves via /api/admin/mcp
    r_app = await client.post(
        "/api/admin/mcp",
        json={"action": "approve_request", "request_id": req_id, "note": "approved"},
        cookies=owner_cookies,
    )
    assert r_app.status_code == 200
    # carol_contrib is now L3 immediately
    me_after = (await client.get("/api/me", cookies=l1_cookies)).json()
    assert me_after["tier"] == "maintainer"
    assert me_after["tier_rank"] == 3

    # Owner health check & catalog override
    r_health = await client.get("/api/admin/health", cookies=owner_cookies)
    assert r_health.status_code == 200
    assert r_health.json()["database"]["ok"] is True

    r_cat = await client.put(
        "/api/admin/catalog",
        json={"section": "actions", "key": "future_mining", "value": {"label": "自动挖矿", "category": "采集"}},
        cookies=owner_cookies,
    )
    assert r_cat.status_code == 200
    assert r_cat.json()["catalog"]["actions"]["future_mining"]["label"] == "自动挖矿"

    # Unified audit log JSON & CSV export
    r_aud = await client.get("/api/admin/audit?limit=20", cookies=owner_cookies)
    assert r_aud.status_code == 200
    assert r_aud.json()["total"] >= 3

    r_csv = await client.get("/api/admin/audit?format=csv", cookies=owner_cookies)
    assert r_csv.status_code == 200
    assert "actor,actor_tier,category,action" in r_csv.text


def test_repo_role_and_tier_suggestion_mapping():
    assert normalize_repo_role("push") == "write"
    assert normalize_repo_role("", {"maintain": True, "push": True}) == "maintain"
    assert suggest_tier_for_repo_member(is_collaborator=True, repo_role="admin") == "maintainer"
    assert suggest_tier_for_repo_member(is_collaborator=True, repo_role="maintain") == "maintainer"
    assert suggest_tier_for_repo_member(is_collaborator=True, repo_role="write") == "core"
    assert suggest_tier_for_repo_member(is_collaborator=True, repo_role="triage") == "core"
    assert suggest_tier_for_repo_member(is_contributor=True, contributions=15) == "core"
    assert suggest_tier_for_repo_member(is_contributor=True, contributions=14) == "contributor"
    assert suggest_tier_for_repo_member(is_pr_author=True) == "contributor"
    assert suggest_tier_for_repo_member() is None


@pytest.mark.asyncio
async def test_repo_developer_auto_grant_policy_and_import(test_env):
    client = test_env["client"]
    app = test_env["app"]
    settings = test_env["settings"]
    cookie_for = test_env["cookie_for"]
    owner_cookies = cookie_for("architect9331", "owner")

    def repo_handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "github.com/login/oauth/access_token" in url:
            body = request.content.decode("utf-8")
            code = "unknown"
            for part in body.split("&"):
                if part.startswith("code="):
                    code = part.split("=", 1)[1]
            return httpx.Response(200, json={"access_token": f"tok_{code}"})
        if url.endswith("api.github.com/user"):
            tok = request.headers.get("Authorization", "").replace("Bearer tok_", "")
            profiles = {
                "c_high": {"id": 2001, "login": "contrib_high", "name": "High Contrib"},
                "c_low": {"id": 2002, "login": "contrib_low", "name": "Low Contrib"},
                "c_pr": {"id": 2003, "login": "pr_only", "name": "PR Author"},
                "c_maint": {"id": 2004, "login": "maint_collab", "name": "Maint Collab"},
                "c_blocked": {"id": 2005, "login": "blocked_dev", "name": "Blocked Dev"},
                "c_outsider": {"id": 2006, "login": "stranger_user", "name": "Stranger"},
            }
            return httpx.Response(200, json=profiles[tok])
        if "/contributors" in url:
            if "page=1" in url:
                return httpx.Response(
                    200,
                    json=[
                        {"id": 2001, "login": "contrib_high", "contributions": 20},
                        {"id": 2002, "login": "contrib_low", "contributions": 5},
                        {"id": 2005, "login": "blocked_dev", "contributions": 30},
                    ],
                )
            return httpx.Response(200, json=[])
        if "/pulls" in url:
            if "page=1" in url:
                return httpx.Response(
                    200,
                    json=[{"user": {"id": 2003, "login": "pr_only"}, "merged_at": "2026-01-01T00:00:00Z"}],
                )
            return httpx.Response(200, json=[])
        if "/collaborators/" in url and url.endswith("/permission"):
            login = url.rsplit("/collaborators/", 1)[1].split("/", 1)[0]
            if login == "maint_collab":
                return httpx.Response(200, json={"permission": "admin", "role_name": "maintain"})
            return httpx.Response(404, json={"message": "Not Found"})
        if "/collaborators" in url:
            if "page=1" in url:
                return httpx.Response(
                    200,
                    json=[{"id": 2004, "login": "maint_collab", "role_name": "maintain"}],
                )
            return httpx.Response(200, json=[])
        return httpx.Response(404, json={"error": "unmocked", "url": url})

    repo_http = httpx.AsyncClient(transport=httpx.MockTransport(repo_handler))
    old_http = app.state.http_client
    old_sync = settings.enable_network_sync
    old_tok = settings.github_api_token
    app.state.http_client = repo_http
    settings.enable_network_sync = True
    settings.github_api_token = "ghp_repo_test_token"

    try:
        # Block a genuine repo contributor first; block must always take precedence
        r_blk = await client.post(
            "/api/admin/access",
            json={"action": "block", "login": "blocked_dev", "note": "abuse"},
            cookies=owner_cookies,
        )
        assert r_blk.status_code == 200

        # Auto-grant is opt-in (default False); enable it explicitly for this scenario.
        r_pol_on = await client.post(
            "/api/admin/access",
            json={"action": "update_repo_policy", "auto_grant_repo_developers": True},
            cookies=owner_cookies,
        )
        assert r_pol_on.status_code == 200
        assert r_pol_on.json()["repo_policy"]["auto_grant_repo_developers"] is True

        async def _oauth_cb(code: str, accept: str = "text/html") -> httpx.Response:
            r_start = await client.get("/auth/github/login", follow_redirects=False)
            st = r_start.cookies.get("mp_telemetry_oauth_state")
            return await client.get(
                f"/auth/github/callback?code={code}&state={st}",
                cookies={"mp_telemetry_oauth_state": st},
                headers={"Accept": accept},
                follow_redirects=False,
            )

        # contrib_high (>= 15 commits) -> auto L2 ("core")
        r_high = await _oauth_cb("c_high")
        assert r_high.status_code == 302
        assert r_high.headers["location"] == "/"
        me_high = (await client.get("/api/me", cookies={"mp_telemetry_session": r_high.cookies["mp_telemetry_session"]})).json()
        assert me_high["tier"] == "core"
        assert me_high["tier_rank"] == 2

        # pr_only -> auto L1 ("contributor")
        r_pr = await _oauth_cb("c_pr")
        assert r_pr.status_code == 302
        me_pr = (await client.get("/api/me", cookies={"mp_telemetry_session": r_pr.cookies["mp_telemetry_session"]})).json()
        assert me_pr["tier"] == "contributor"

        # maint_collab (maintain collaborator) -> auto L3 ("maintainer")
        r_maint = await _oauth_cb("c_maint")
        assert r_maint.status_code == 302
        me_maint = (await client.get("/api/me", cookies={"mp_telemetry_session": r_maint.cookies["mp_telemetry_session"]})).json()
        assert me_maint["tier"] == "maintainer"

        # blocked_dev remains denied even though in contributors with 30 commits
        r_b_html = await _oauth_cb("c_blocked", accept="text/html")
        assert r_b_html.status_code == 302
        assert r_b_html.headers["location"] == "/login?error=blocked&login=blocked_dev"
        r_b_json = await _oauth_cb("c_blocked", accept="application/json")
        assert r_b_json.status_code == 403
        assert r_b_json.json()["error"] == "blocked"

        # stranger_user outside repo -> denied (not_in_allowlist)
        r_out_html = await _oauth_cb("c_outsider", accept="text/html")
        assert r_out_html.status_code == 302
        assert r_out_html.headers["location"] == "/login?error=not_in_allowlist&login=stranger_user"
        r_out_json = await _oauth_cb("c_outsider", accept="application/json")
        assert r_out_json.status_code == 403
        assert r_out_json.json()["error"] == "not_in_allowlist"

        # Owner manually upgrades pr_only to L3 -> preserved across re-login
        await client.post(
            "/api/admin/access",
            json={"action": "set_tier", "login": "pr_only", "tier": "maintainer", "note": "promoted manually"},
            cookies=owner_cookies,
        )
        r_pr2 = await _oauth_cb("c_pr")
        me_pr2 = (await client.get("/api/me", cookies={"mp_telemetry_session": r_pr2.cookies["mp_telemetry_session"]})).json()
        assert me_pr2["tier"] == "maintainer"

        # Strict allowlist toggle disables auto-grant for contrib_low
        r_pol = await client.post(
            "/api/admin/access",
            json={"action": "update_repo_policy", "auto_grant_repo_developers": False, "repo_core_min_contributions": 10},
            cookies=owner_cookies,
        )
        assert r_pol.status_code == 200
        assert r_pol.json()["repo_policy"]["auto_grant_repo_developers"] is False
        assert r_pol.json()["repo_policy"]["repo_core_min_contributions"] == 10

        r_low_denied = await _oauth_cb("c_low", accept="application/json")
        assert r_low_denied.status_code == 403
        assert r_low_denied.json()["error"] == "not_in_allowlist"

        # Batch import imports contrib_low at recommended tier L1 ("contributor")
        r_imp = await client.post(
            "/api/admin/access",
            json={"action": "import_candidates"},
            cookies=owner_cookies,
        )
        assert r_imp.status_code == 200
        assert r_imp.json()["import_result"]["imported"] >= 1
        assert any(m["login"] == "contrib_low" and m["tier"] == "contributor" for m in r_imp.json()["members"])
    finally:
        app.state.http_client = old_http
        settings.enable_network_sync = old_sync
        settings.github_api_token = old_tok
        await repo_http.aclose()
