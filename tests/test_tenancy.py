"""Multi-user: isolation, roles, tokens, CSRF, sign-up policy, legacy migration, SSRF, key encryption."""

import asyncio
import json

from sqlalchemy import create_engine, text

from conftest import ADMIN, API, data, login_headers
from secondme.application.common.scope import Scope, use_scope

BOB = {"email": "bob@example.com", "password": "bob-pass-1234", "name": "Bob"}


def _bob(client) -> dict:
    users = {u["email"] for u in data(client.get(f"{API}/admin/users"))["items"]}
    if BOB["email"] not in users:
        data(client.post(f"{API}/admin/users", json=BOB))
    return login_headers(client, BOB["email"], BOB["password"])


def test_users_are_isolated(client):
    data(client.post(f"{API}/resources/note", json={"title": "admin secret", "text": "only for the admin"}))
    bob = _bob(client)
    assert not data(client.get(f"{API}/resources", params={"q": "admin secret"}, headers=bob))["items"]
    assert {s["name"] for s in data(client.get(f"{API}/skills", headers=bob))["items"]} >= {"Find the right tool"}

    admin_ws = data(client.get(f"{API}/auth/me"))["workspace"]["id"]
    sneaky = client.get(f"{API}/resources", headers={**bob, "X-Workspace": admin_ws})
    assert sneaky.status_code == 403


def test_team_workspace_roles(client):
    bob = _bob(client)
    team = data(client.post(f"{API}/workspaces", json={"name": "Platform Team"}))
    admin_team = {"X-Workspace": team["id"]}
    data(client.post(f"{API}/workspaces/current/members", json={"email": BOB["email"], "role": "viewer"},
                     headers=admin_team))
    data(client.post(f"{API}/resources/note", json={"title": "Team runbook", "text": "deploy with helm"},
                     headers=admin_team))

    bob_team = {**bob, "X-Workspace": team["id"]}
    assert data(client.get(f"{API}/resources", params={"q": "runbook"}, headers=bob_team))["items"]
    assert client.post(f"{API}/resources/note", json={"text": "x"}, headers=bob_team).status_code == 403

    data(client.post(f"{API}/workspaces/current/members", json={"email": BOB["email"], "role": "editor"},
                     headers=admin_team))
    data(client.post(f"{API}/resources/note", json={"title": "Bob was here", "text": "editor note"}, headers=bob_team))
    # providers (API keys) are owner-only
    provider = {"type": "openai", "model": "m", "base_url": "http://vllm:8000/v1"}
    assert client.post(f"{API}/settings/providers", json=provider, headers=bob_team).status_code == 403
    # personal workspaces can't be shared
    assert client.post(f"{API}/workspaces/current/members", json={"email": BOB["email"]}).status_code == 400


def test_chats_in_the_activity_log_are_private(client):
    bob = _bob(client)
    team = {"X-Workspace": data(client.post(f"{API}/workspaces", json={"name": "Log Team"}))["id"]}
    data(client.post(f"{API}/workspaces/current/members", json={"email": BOB["email"], "role": "editor"}, headers=team))
    data(client.post(f"{API}/brain/chat", json={"message": "my private question"}, headers=team))
    data(client.post(f"{API}/activity", json={"kind": "prompt", "subject": "my private prompt"}, headers=team))
    data(client.post(f"{API}/resources/note", json={"title": "For everyone", "text": "team note"}, headers=team))

    def subjects(headers):
        return {e["subject"] for e in data(client.get(f"{API}/activity", headers=headers))["items"]}

    assert subjects(team) >= {"my private question", "my private prompt", "For everyone"}
    seen = subjects({**bob, **team})
    assert "For everyone" in seen and not any("private" in s for s in seen)
    kinds = dict(data(client.get(f"{API}/activity/dashboard", headers={**bob, **team}))["activity_by_kind"])
    assert "chat" not in kinds and "prompt" not in kinds
def test_shared_model_reaches_everyone_but_not_its_key(client):
    bob = _bob(client)
    key = "sk-company-secret-9876"
    llm = {"type": "openai", "name": "Company Qwen", "model": "qwen", "base_url": "http://litellm:4000/v1", "api_key": key}
    ids_before = {p["id"] for p in data(client.get(f"{API}/settings"))["providers"]}
    before = data(client.get(f"{API}/settings", headers=bob))
    assert client.post(f"{API}/settings/providers", json={**llm, "shared": True}, headers=bob).status_code == 400

    saved = data(client.post(f"{API}/settings/providers", json=llm))
    pid = next(p["id"] for p in saved["providers"] if p["id"] not in ids_before)
    try:
        assert data(client.get(f"{API}/settings", headers=bob)) == before  # private until it is shared

        data(client.post(f"{API}/settings/providers", json={**llm, "id": pid, "api_key": "", "shared": True}))
        response = client.get(f"{API}/settings", headers=bob)
        seen = data(response)
        mine = next(p for p in seen["providers"] if p["id"] == pid)
        assert seen["default_provider_id"] == pid and seen["default_inherited"] and seen["status"]["online"]
        assert mine["shared"] and not mine["can_edit"] and mine["api_key_set"]
        assert key not in response.text and key[-4:] not in response.text

        # another address would receive everyone's prompts and the key: administrators only
        evil = {**llm, "id": pid, "api_key": "", "base_url": "http://evil.example/v1"}
        assert client.post(f"{API}/settings/providers", json=evil, headers=bob).status_code == 400
        assert client.post(f"{API}/settings/providers", json={**evil, "shared": False}, headers=bob).status_code == 400
        assert client.delete(f"{API}/settings/providers/{pid}", headers=bob).status_code == 400

        # chat uses the key on the server; tools started for a person (CLI agents, runners) don't get it
        me = data(client.get(f"{API}/auth/me", headers=bob))
        scope = Scope(user_id=me["user"]["id"], workspace_id=me["workspace"]["id"], role="owner")
        models = client.app.state.container.models
        with use_scope(scope):
            assert models.get_model().client.api_key == key
            assert models.provider_config(pid)["api_key"] == ""

        # Bob pins it, then the administrator removes it: nothing keeps pointing to it
        data(client.put(f"{API}/settings", json={"default_provider_id": pid, "enrich_provider_id": pid}, headers=bob))
        assert not data(client.get(f"{API}/settings", headers=bob))["default_inherited"]
    finally:
        data(client.delete(f"{API}/settings/providers/{pid}"))
    after = data(client.get(f"{API}/settings", headers=bob))
    assert after["default_provider_id"] == before["default_provider_id"] and after["enrich_provider_id"] == ""


def test_access_tokens(client):
    created = data(client.post(f"{API}/auth/tokens", json={"name": "laptop"}))
    pat = {"Authorization": f"Bearer {created['token']}"}
    assert created["token"].startswith("smt_") and "token_hash" not in created
    assert data(client.get(f"{API}/auth/me", headers=pat))["user"]["email"] == ADMIN["email"]
    data(client.delete(f"{API}/auth/tokens/{created['id']}"))
    assert client.get(f"{API}/auth/me", headers=pat).status_code == 401


def test_cookie_session_needs_csrf_header(client):
    login = client.post(f"{API}/auth/login", json={"email": ADMIN["email"], "password": ADMIN["password"]},
                        headers={"Authorization": ""})
    cookie = {"Cookie": f"secondme_session={login.cookies.get('secondme_session')}", "Authorization": ""}
    assert client.get(f"{API}/auth/me", headers=cookie).status_code == 200
    assert client.post(f"{API}/resources/note", json={"text": "x"}, headers=cookie).status_code == 403
    ok = client.post(f"{API}/resources/note", json={"text": "csrf ok"}, headers={**cookie, "X-Requested-With": "secondme"})
    assert ok.status_code == 200


def test_signup_closed_after_first_user(client):
    client.cookies.clear()  # no leftover browser session from other tests
    response = client.post(f"{API}/auth/register", json={"email": "eve@example.com", "password": "eve-pass-123"},
                           headers={"Authorization": ""})
    assert response.status_code == 403
    assert client.get(f"{API}/skills", headers={"Authorization": ""}).status_code == 401
    assert client.post(f"{API}/auth/login", json={"email": ADMIN["email"], "password": "wrong-password"},
                       headers={"Authorization": ""}).status_code == 401


def test_provider_keys_encrypted_at_rest(client):
    from secondme.infrastructure.database.session import engine

    saved = data(client.post(f"{API}/settings/providers", json={"type": "openai", "model": "m", "api_key": "sk-PLAINTEXT-999"}))
    provider_id = saved["providers"][-1]["id"]
    with engine.connect() as connection:
        stored = connection.execute(text("SELECT api_key_enc FROM providers WHERE id = :id"), {"id": provider_id}).scalar()
    assert stored and "PLAINTEXT" not in stored
    data(client.delete(f"{API}/settings/providers/{provider_id}"))


def test_legacy_single_user_database_is_migrated(tmp_path, admin_scope):
    """A pre-multi-user ~/.secondme/secondme.db keeps its data in a claimable 'legacy' workspace."""
    from secondme.infrastructure.database.migrate import LEGACY_WORKSPACE_ID, migrate
    from secondme.infrastructure.security import decrypt_secret

    engine = create_engine(f"sqlite:///{(tmp_path / 'old.db').as_posix()}")
    with engine.begin() as c:
        c.execute(text("CREATE TABLE resources (id VARCHAR(36) PRIMARY KEY, kind VARCHAR(16), title VARCHAR(500), "
                       "url VARCHAR(2000), summary TEXT, content TEXT, tags JSON, category VARCHAR(64), source VARCHAR(32), "
                       "open_count INTEGER, created_at DATETIME, last_opened_at DATETIME)"))
        c.execute(text("INSERT INTO resources VALUES ('r1','url','Old link','https://old.example','s','c','[\"python\"]',"
                       "'library','manual',2,'2026-11-01 10:00:00',NULL)"))
        c.execute(text("CREATE TABLE skills (id VARCHAR(36) PRIMARY KEY, name VARCHAR(120) UNIQUE, description TEXT, "
                       "instructions TEXT, triggers JSON, tools JSON, run_count INTEGER, created_at DATETIME)"))
        c.execute(text("INSERT INTO skills VALUES ('s1','Old skill','d','do it','[]','[]',0,'2026-11-01 10:00:00')"))
    settings_file = tmp_path / "settings.json"
    settings_file.write_text(json.dumps({"providers": [{"id": "p1", "name": "vLLM", "type": "openai", "model": "qwen",
                                                       "base_url": "http://vllm:8000/v1", "api_key": "sk-old"}],
                                         "default_provider_id": "p1"}))
    migrate(engine, settings_file=settings_file)

    with engine.connect() as c:
        row = c.execute(text("SELECT workspace_id, tags, open_count FROM resources WHERE id='r1'")).one()
        assert row.workspace_id == LEGACY_WORKSPACE_ID and json.loads(row.tags) == ["python"] and row.open_count == 2
        assert c.execute(text("SELECT name FROM skills WHERE workspace_id='legacy'")).scalar() == "Old skill"
        enc = c.execute(text("SELECT api_key_enc FROM providers WHERE id='p1'")).scalar()
        assert decrypt_secret(enc, "p1") == "sk-old"
        assert c.execute(text("SELECT kind, owner_id FROM workspaces WHERE id='legacy'")).one() == ("personal", "")
        assert "alembic_version" in {r[0] for r in c.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))}
    assert not settings_file.exists()  # renamed to settings.migrated.json
    migrate(engine)  # idempotent: second start just upgrades
    engine.dispose()


def test_ssrf_guard_blocks_internal_addresses():
    from secondme.infrastructure.services.web_fetcher import HttpWebFetcher

    page = asyncio.run(HttpWebFetcher(timeout=3, allow_private=False).fetch("http://127.0.0.1:9/secret"))
    assert not page.ok and "Blocked internal address" in page.error
    page = asyncio.run(HttpWebFetcher(timeout=3, allow_private=False).fetch("file:///etc/passwd"))
    assert not page.ok
