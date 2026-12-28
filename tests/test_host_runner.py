"""The desktop app runs a shared server's worker agents on this computer by itself (no runner command)."""

import asyncio
import json
import threading

import httpx

from conftest import API, data
from secondme.infrastructure.config.settings import settings
from secondme.infrastructure.services import host_runner
from secondme.infrastructure.services.host_runner import HostRunner, save_connection, saved_token, shared_server, use_shared_data


def fake_server(request: httpx.Request) -> httpx.Response:
    if request.url.path == "/api/v1/auth/login":
        body = json.loads(request.content)
        if body["password"] != "right":
            return httpx.Response(401, json={"detail": "Wrong email or password"})
        return httpx.Response(200, json={"data": {"token": "session"}})
    if request.url.path == "/api/v1/auth/tokens":
        assert request.headers["authorization"] == "Bearer session"
        return httpx.Response(200, json={"data": {"token": "smt_runner"}})
    if request.url.path == "/api/v1/auth/me":
        ok = request.headers["authorization"] == "Bearer smt_runner"
        return httpx.Response(200 if ok else 401, json={"data": {"user": {"email": "me@x.com"}}})
    return httpx.Response(404)


def test_sign_in_once_then_it_serves_in_the_background(tmp_path):
    served, running = [], threading.Event()

    def serve(config, stop, on_online):
        served.append(config)
        on_online({"id": "r1"})
        running.set()
        stop.wait(5)

    runner = HostRunner(tmp_path, 8765, serve=serve, transport=httpx.MockTransport(fake_server))
    wrong = None
    try:
        asyncio.run(runner.connect("https://sm.company.com", "me@x.com", "wrong"))
    except ValueError as exc:
        wrong = str(exc)
    assert "Wrong email or password" in wrong and not runner.status()["connected"]

    status = asyncio.run(runner.connect("https://sm.company.com/", "me@x.com", "right"))
    assert running.wait(5) and served[0]["server"] == "https://sm.company.com" and served[0]["token"] == "smt_runner"
    assert status["connected"] and runner.status()["state"] == "online"
    assert json.loads((tmp_path / "runner.json").read_text())["token"] == "smt_runner"

    # next start of SecondMe: it serves again without asking
    again = HostRunner(tmp_path, 8765, serve=serve)
    assert again.config()["server"] == "https://sm.company.com"

    runner.disconnect()
    assert runner.status() == {"available": True, "connected": False, "server": "", "name": "", "use_data": False,
                               "state": "off", "error": ""}


def test_the_servers_data_is_used_until_switched_back(tmp_path):
    own = {"server": "http://127.0.0.1:8765", "token": "smt_own", "workspace": "w1"}
    client = tmp_path / "client.json"
    client.write_text(json.dumps(own))
    runner = HostRunner(tmp_path, 8765, serve=lambda *a: a[1].wait(5), transport=httpx.MockTransport(fake_server))

    status = asyncio.run(runner.connect("https://sm.company.com", "me@x.com", "right", use_data=True))
    shared = {"server": "https://sm.company.com", "token": "smt_runner", "workspace": ""}
    assert status["use_data"] and shared_server(tmp_path) == shared["server"] and json.loads(client.read_text()) == shared

    use_shared_data(tmp_path, False)  # the tray: the own data again, the server's workers stay connected
    assert shared_server(tmp_path) == "" and json.loads(client.read_text()) == own and runner.config()
    use_shared_data(tmp_path, True)
    asyncio.run(runner.connect("https://sm.company.com", token="smt_runner", use_data=True))  # signed in once more
    assert json.loads(client.read_text()) == shared
    runner.disconnect()
    assert shared_server(tmp_path) == "" and json.loads(client.read_text()) == own


def test_uses_an_existing_client_login_but_never_this_app_itself(tmp_path):
    client = tmp_path / "client.json"
    client.write_text(json.dumps({"server": "http://127.0.0.1:8765", "token": "smt_local"}))
    assert HostRunner(tmp_path, 8765).config() is None  # that is this SecondMe: workers already run here
    client.write_text(json.dumps({"server": "https://sm.company.com", "token": "smt_x"}))
    assert HostRunner(tmp_path, 8765).config()["token"] == "smt_x"
    assert HostRunner(tmp_path, 8765, is_server=True).status()["connected"] is False


def test_host_runner_endpoints(client):
    status = data(client.get(f"{API}/host-runner"))
    assert status["available"] is True and status["connected"] is False
    response = client.post(f"{API}/host-runner", json={"server": "https://sm.company.com"})
    assert response.status_code == 400  # neither a password nor a token


SERVER = "https://sm.company.com"


def test_an_app_built_for_a_server_opens_it_until_the_person_chooses_otherwise(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "SHARED_SERVER", SERVER + "/")
    own = {"server": "http://127.0.0.1:8765", "token": "smt_own", "workspace": ""}
    client = tmp_path / "client.json"
    client.write_text(json.dumps(own))
    assert shared_server(tmp_path) == SERVER
    use_shared_data(tmp_path, False)  # the tray, before signing in: the own sign-in stays as it is
    assert shared_server(tmp_path) == "" and json.loads(client.read_text()) == own
    use_shared_data(tmp_path, True)
    assert shared_server(tmp_path) == SERVER and json.loads(client.read_text()) == own

    save_connection(tmp_path, SERVER, "smt_runner", use_data=True)
    assert json.loads(client.read_text())["server"] == SERVER
    HostRunner(tmp_path, 8765, serve=lambda *a: a[1].wait(5)).disconnect()
    assert shared_server(tmp_path) == "" and json.loads(client.read_text()) == own


def test_this_computers_token_is_used_when_the_server_knows_it(tmp_path, monkeypatch):
    sent = []

    def get(url, headers, **_):
        sent.append(headers["Authorization"])
        return httpx.Response(200 if headers["Authorization"] == "Bearer smt_moved" else 401)

    monkeypatch.setattr(host_runner.httpx, "get", get)
    client = tmp_path / "client.json"
    client.write_text(json.dumps({"server": "https://other.com", "token": "smt_moved"}))
    assert saved_token(tmp_path, SERVER) == "" and not sent  # another server's token stays here
    client.write_text(json.dumps({"server": "http://127.0.0.1:8765", "token": "smt_unknown"}))
    assert saved_token(tmp_path, SERVER) == "" and not (tmp_path / "runner.json").exists()
    client.write_text(json.dumps({"server": "http://127.0.0.1:8765", "token": "smt_moved"}))
    assert saved_token(tmp_path, SERVER) == "smt_moved"
    assert shared_server(tmp_path) == SERVER and json.loads(client.read_text())["server"] == SERVER


def test_workers_start_when_the_window_connects(tmp_path):
    served, running = [], threading.Event()

    def serve(config, stop, on_online):
        served.append(config["token"])
        running.set()
        stop.wait(10)

    runner = HostRunner(tmp_path, 8765, serve=serve)
    runner.start()
    assert runner.status()["state"] == "off"
    for token in ("smt_first", "smt_second"):  # signed in, then someone else signed in
        save_connection(tmp_path, SERVER, token, use_data=True)
        assert running.wait(8) and served[-1] == token
        running.clear()
    runner.stop()


def test_a_token_opens_a_browser_session(client):
    token = data(client.post(f"{API}/auth/tokens", json={"name": "window"}))["token"]
    assert client.post(f"{API}/auth/session", headers={"Authorization": "Bearer smt_wrong"}).status_code == 401
    opened = client.post(f"{API}/auth/session", headers={"Authorization": f"Bearer {token}"})
    assert opened.status_code == 200 and opened.cookies["secondme_session"]
    client.cookies.clear()
