"""Per-user tokens for native clients (iOS Figure-Capture plan P4a): the PKCE authorize/login/token
flow, bearer-authenticated publishing as the user, token revocation, OIDC return_to safety, and
self-service account deletion. The service-key path is unchanged."""

import base64
import hashlib
import os
import re
import secrets
import tempfile

import pytest
from fastapi.testclient import TestClient

from cxd_server.app import create_dashboards_app, safe_native_return_path
from cxd_server.store import DashboardStore


def _pkce():
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    return verifier, challenge


@pytest.fixture
def store(tmp_path):
    st = DashboardStore(str(tmp_path / "d.db"))
    st.create_user("alice", "secret1")
    st.create_user("bob", "secret1")
    return st


@pytest.fixture
def app(store):
    return create_dashboards_app(store=store, session_secret="test-secret", serve_static=False)


def _client(app):
    return TestClient(app, follow_redirects=False)


def _authorize_code(client, challenge, username="alice", password="secret1", state="xyz"):
    """Walk GET authorize (sign-in page) -> POST login -> capture the one-time code."""
    params = {"client_id": "cxcapture", "redirect_uri": "cxcapture://auth",
              "code_challenge": challenge, "state": state}
    page = client.get("/auth/native/authorize", params=params)
    assert page.status_code == 200
    assert "native/login" in page.text
    csrf = re.search(r'name="csrf" value="([^"]+)"', page.text).group(1)
    r = client.post("/auth/native/login",
                    data=dict(params, username=username, password=password, csrf=csrf))
    assert r.status_code == 302, r.text
    loc = r.headers["location"]
    assert loc.startswith("cxcapture://auth?")
    assert "state=" + state in loc
    return re.search(r"code=([^&]+)", loc).group(1)


# ------------------------------------------------------------------------------- sign-in page


def test_signin_page_renders(app):
    r = _client(app).get("/auth/native/authorize",
                         params={"client_id": "cxcapture", "redirect_uri": "cxcapture://auth",
                                 "code_challenge": "abc", "state": "s"})
    assert r.status_code == 200
    assert "<form" in r.text and "native/login" in r.text


def test_unknown_client_rejected(app):
    r = _client(app).get("/auth/native/authorize",
                         params={"client_id": "evil", "redirect_uri": "evil://x",
                                 "code_challenge": "abc", "state": "s"})
    assert r.status_code == 400


def test_bad_csrf_reprompts(app):
    verifier, challenge = _pkce()
    c = _client(app)
    params = {"client_id": "cxcapture", "redirect_uri": "cxcapture://auth",
              "code_challenge": challenge, "state": "s"}
    c.get("/auth/native/authorize", params=params)
    r = c.post("/auth/native/login", data=dict(params, username="alice", password="secret1", csrf="wrong"))
    assert r.status_code == 401
    assert "expired" in r.text.lower()


# ------------------------------------------------------------------------------- happy path


def test_pkce_happy_path_and_bearer_publish(app, store):
    verifier, challenge = _pkce()
    code = _authorize_code(_client(app), challenge)
    r = _client(app).post("/auth/native/token", json={"code": code, "code_verifier": verifier})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["username"] == "alice" and body["token_type"] == "Bearer"
    token = body["token"]

    pub = _client(app).post("/api/dashboards",
                            json={"id": "fig1", "title": "Figure", "panels": {}, "layout": {}},
                            headers={"Authorization": "Bearer " + token})
    assert pub.status_code == 200, pub.text
    assert [d["id"] for d in store.list_dashboards("alice")] == ["fig1"]
    assert store.list_dashboards("bob") == []


def test_wrong_verifier_rejected(app):
    _verifier, challenge = _pkce()
    code = _authorize_code(_client(app), challenge)
    r = _client(app).post("/auth/native/token",
                          json={"code": code, "code_verifier": "not-the-verifier"})
    assert r.status_code == 400


def test_code_is_single_use(app):
    verifier, challenge = _pkce()
    c = _client(app)
    code = _authorize_code(c, challenge)
    assert c.post("/auth/native/token", json={"code": code, "code_verifier": verifier}).status_code == 200
    again = c.post("/auth/native/token", json={"code": code, "code_verifier": verifier})
    assert again.status_code == 400


def test_expired_code_rejected(app, monkeypatch):
    import cxd_server.app as appmod
    verifier, challenge = _pkce()
    code = _authorize_code(_client(app), challenge)
    real = appmod.time.time
    monkeypatch.setattr(appmod.time, "time", lambda: real() + 120)   # past the 60 s TTL
    r = _client(app).post("/auth/native/token", json={"code": code, "code_verifier": verifier})
    assert r.status_code == 400


# ------------------------------------------------------------------------------- token lifecycle


def test_revoked_token_is_401(app):
    verifier, challenge = _pkce()
    code = _authorize_code(_client(app), challenge)
    token = _client(app).post("/auth/native/token",
                              json={"code": code, "code_verifier": verifier}).json()["token"]
    hdr = {"Authorization": "Bearer " + token}
    listed = _client(app).get("/api/account/tokens", headers=hdr)
    assert listed.status_code == 200
    token_id = listed.json()["tokens"][0]["id"]
    assert _client(app).delete("/api/account/tokens/%s" % token_id, headers=hdr).status_code == 200
    # Revoked: can no longer act as the user.
    after = _client(app).post("/api/dashboards", json={"id": "x", "panels": {}, "layout": {}}, headers=hdr)
    assert after.status_code == 401


# ------------------------------------------------------------------------------- OIDC return_to safety


def test_return_to_rejects_absolute_and_offpath():
    assert safe_native_return_path("https://evil.example/steal") is None
    assert safe_native_return_path("//evil.example") is None
    assert safe_native_return_path("/api/dashboards") is None
    assert safe_native_return_path("/auth/native/authorize?client_id=cxcapture") == \
        "/auth/native/authorize?client_id=cxcapture"


# ------------------------------------------------------------------------------- self-delete


def test_self_delete_removes_user_tokens_and_dashboards(app, store):
    verifier, challenge = _pkce()
    code = _authorize_code(_client(app), challenge)
    token = _client(app).post("/auth/native/token",
                              json={"code": code, "code_verifier": verifier}).json()["token"]
    hdr = {"Authorization": "Bearer " + token}
    _client(app).post("/api/dashboards", json={"id": "d", "panels": {}, "layout": {}}, headers=hdr)
    assert store.list_dashboards("alice") and store.list_tokens("alice")

    # A session account self-deletes with a password confirmation.
    sess = _client(app)
    sess.post("/auth/login", json={"username": "alice", "password": "secret1"})
    bad = sess.request("DELETE", "/api/account", json={"password": "wrong"})
    assert bad.status_code == 403
    ok = sess.request("DELETE", "/api/account", json={"password": "secret1"})
    assert ok.status_code == 200 and ok.json()["deleted"] == "alice"
    assert "alice" not in store.list_users()
    assert store.list_dashboards("alice") == []
    assert store.list_tokens("alice") == []
    # The revoked/deleted token no longer authenticates.
    assert _client(app).get("/api/account/tokens", headers=hdr).status_code == 401


# ------------------------------------------------------------------------------- service key unchanged


def test_service_key_still_works(store, monkeypatch, tmp_path):
    monkeypatch.setenv("CXD_API_KEY", "svc-secret")
    monkeypatch.setenv("CXD_API_USER", "alice")
    app = create_dashboards_app(store=store, session_secret="s", serve_static=False)
    r = _client(app).post("/api/dashboards", json={"id": "svc", "panels": {}, "layout": {}},
                          headers={"X-Cxd-Api-Key": "svc-secret"})
    assert r.status_code == 200, r.text
    assert any(d["id"] == "svc" for d in store.list_dashboards("alice"))
