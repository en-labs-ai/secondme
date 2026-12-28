"""A shared server uses the internet through the person's own computer: keys stay on the server, the computer only
passes encrypted bytes on. And an admin sets the web search for everyone."""

import asyncio
import ssl
import threading
import time
from datetime import UTC, datetime, timedelta

import httpx
import pytest
import uvicorn

from conftest import ADMIN, API, data, login_headers
from secondme.application.common.interfaces import PageInfo
from secondme.application.common.scope import use_scope
from secondme.application.web import relay as relay_module
from secondme.client import ApiClient, ClientConfig
from secondme.infrastructure.services import web_on_pc
from secondme.infrastructure.services.web_on_pc import InternetOverPc, PcWebFetcher
from secondme.infrastructure.services.web_search import WebSearch


@pytest.fixture
def search(client):
    """The web search for everyone; the file is removed again afterwards."""
    store = client.app.state.container.search_settings
    yield store
    store._file.unlink(missing_ok=True)


@pytest.fixture
def bob(client):
    client.post(f"{API}/admin/users", json={"email": "webbob@example.com", "password": "webbob-pass-1"})
    return login_headers(client, "webbob@example.com", "webbob-pass-1")


def _ask(client, scope, work):
    """Run *work* (a coroutine function) in the server, as this person."""
    async def run():
        with use_scope(scope):
            return await work()

    return client.portal.call(run)


def _certificate(folder):
    """A certificate for api.search.brave.com that only the test's server trusts."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "test")])
    now = datetime.now(UTC)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key()).serial_number(1)
            .not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("api.search.brave.com")]), False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), True).sign(key, hashes.SHA256()))
    pem = folder / "service.pem"
    pem.write_bytes(cert.public_bytes(serialization.Encoding.PEM) + key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    return pem


@pytest.fixture
def computer(client, admin_scope, tmp_path, monkeypatch):
    """The admin's computer (desktop app) and a stand-in for the Brave service on the internet.
    Gives the bytes that passed the computer, the requests the service got, and the certificate it has."""
    passed, requests, pem = [], [], _certificate(tmp_path)

    async def brave(reader, writer):
        head = await reader.readuntil(b"\r\n\r\n")
        requests.append(head.decode())
        size = 300_000 if b"q=big" in head else 1  # bigger than one packet
        body = ('{"web": {"results": [{"title": "%s", "url": "https://example.com", "description": "d"}]}}' % ("x" * size)).encode()
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
        await writer.drain()
        writer.close()

    tls = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    tls.load_cert_chain(pem)
    service = client.portal.call(lambda: asyncio.start_server(brave, "127.0.0.1", 0, ssl=tls))
    site = uvicorn.Server(uvicorn.Config(client.app, port=0, lifespan="off", log_config=None))
    client.portal.start_task_soon(site.serve)
    while not site.started:
        time.sleep(0.02)

    async def dial(host):  # the computer's connection to the internet
        reader, writer = await asyncio.open_connection("127.0.0.1", service.sockets[0].getsockname()[1])
        write = writer.write
        writer.write = lambda sent: (passed.append(bytes(sent)), write(sent))[1]
        return reader, writer

    monkeypatch.setattr(web_on_pc, "_open", dial)
    login = data(client.post(f"{API}/auth/login", json={"email": ADMIN["email"], "password": ADMIN["password"]}))
    api = ApiClient(ClientConfig(server=f"http://127.0.0.1:{site.servers[0].sockets[0].getsockname()[1]}", token=login["token"]))
    stop, relay = threading.Event(), client.app.state.container.web_relay
    relay._seen.clear()
    threading.Thread(target=web_on_pc.serve, args=(api, stop), daemon=True).start()
    while admin_scope.user_id not in relay._seen:
        time.sleep(0.02)
    yield passed, requests, pem
    stop.set()
    site.should_exit = site.force_exit = True
    client.portal.call(lambda: _wake(relay, admin_scope.user_id))  # ends the long poll that is still waiting
    client.portal.call(service.close)  # in the server's own thread: asyncio isn't thread-safe


async def _wake(relay, user_id):
    relay._answers["wake-up"] = (user_id, asyncio.get_running_loop().create_future())
    relay._queue(user_id).put_nowait({"id": "wake-up", "action": "none"})


def test_an_admin_sets_the_search_for_everyone(client, search, bob):
    assert client.put(f"{API}/admin/search", json={"provider": "tavily", "api_key": "x"}, headers=bob).status_code == 403
    assert client.get(f"{API}/admin/search", headers=bob).status_code == 403
    assert client.put(f"{API}/admin/search", json={"provider": "tavily"}).status_code == 400  # no key
    data(client.put(f"{API}/admin/search", json={"provider": "tavily", "api_key": "tvly-SECRET"}))
    assert data(client.get(f"{API}/admin/search")) == {"provider": "tavily", "url": "", "has_api_key": True}
    assert "tvly-SECRET" not in search._file.read_text()
    assert search.get()["search_api_key"] == "tvly-SECRET"  # no workspace needed: the same for every person
    data(client.put(f"{API}/admin/search", json={"provider": "tavily"}))  # empty key: keeps the saved one
    assert search.get()["search_api_key"] == "tvly-SECRET"
    assert client.put(f"{API}/admin/search", json={"provider": "brave"}).status_code == 400  # never gets Tavily's key


def test_the_computer_never_sees_the_key(client, search, admin_scope, computer):
    passed, requests, pem = computer
    data(client.put(f"{API}/admin/search", json={"provider": "brave", "api_key": "brave-SECRET"}))
    relay = client.app.state.container.web_relay
    web = WebSearch(search, "", InternetOverPc(relay, ssl.create_default_context(cafile=pem)))

    assert _ask(client, admin_scope, lambda: web.search("pdf"))[0]["url"] == "https://example.com"
    assert "brave-SECRET" in requests[0] and "q=pdf" in requests[0]  # the service got the key and the question...
    through = b"".join(passed)
    assert through and b"brave-SECRET" not in through and b"q=pdf" not in through  # ...the computer only encrypted bytes

    async def several():
        return await asyncio.gather(*(web.search("big") for _ in range(10)))

    assert [len(found[0]["title"]) for found in _ask(client, admin_scope, several)] == [300_000] * 10
    assert not relay._answers


def test_a_computer_that_pretends_to_be_the_service_gets_nothing(client, search, admin_scope, computer):
    passed, requests, _ = computer
    data(client.put(f"{API}/admin/search", json={"provider": "brave", "api_key": "brave-SECRET"}))
    web = WebSearch(search, "", InternetOverPc(client.app.state.container.web_relay))  # this certificate isn't trusted
    with pytest.raises(RuntimeError, match="CERTIFICATE_VERIFY_FAILED"):
        _ask(client, admin_scope, lambda: web.search("pdf"))
    assert not requests


def test_only_known_services_and_public_pages(client, admin_scope, computer, monkeypatch):
    relay = client.app.state.container.web_relay
    with pytest.raises(RuntimeError, match="not a service SecondMe uses"):
        _ask(client, admin_scope, lambda: relay.ask("connect", host="intranet.company.com"))

    async def do_fetch(self, url):
        return PageInfo(url=url, title="Page", text=f"private allowed: {not self._hooks}")

    monkeypatch.setattr(web_on_pc.HttpWebFetcher, "fetch", do_fetch)
    page = _ask(client, admin_scope, lambda: PcWebFetcher(relay).fetch("https://example.com"))
    assert page.ok and page.title == "Page" and page.text == "private allowed: False"


def test_without_a_computer_it_says_what_to_do(client, admin_scope):
    relay = client.app.state.container.web_relay
    relay._seen.clear()

    async def github():
        async with httpx.AsyncClient(transport=InternetOverPc(relay)) as http:
            await http.get("https://api.github.com/user")

    with pytest.raises(httpx.ConnectError, match="start the SecondMe desktop app"):
        _ask(client, admin_scope, github)
    assert "desktop app" in _ask(client, admin_scope, lambda: PcWebFetcher(relay).fetch("https://example.com")).error


def test_a_computer_only_gets_its_own_persons_requests(client, admin_scope, bob, monkeypatch):
    from starlette.websockets import WebSocketDisconnect

    relay = client.app.state.container.web_relay
    monkeypatch.setattr(relay_module, "ANSWER_SECONDS", 1)

    async def work():
        await relay.next(admin_scope.user_id, 0)  # the admin's computer is online
        return await relay.ask("connect", host="api.github.com")

    answers = []

    def asking():
        try:
            _ask(client, admin_scope, work)
        except RuntimeError as exc:
            answers.append(str(exc))

    thread = threading.Thread(target=asking)
    thread.start()
    while not relay._answers and thread.is_alive():
        time.sleep(0.01)
    request_id = next(iter(relay._answers))
    assert data(client.get(f"{API}/web-requests/next", params={"wait": 0.1}, headers=bob)) is None
    assert client.post(f"{API}/web-requests/{request_id}/result", json={"result": "x"}, headers=bob).status_code == 404
    for headers in (bob, {"Authorization": "Bearer wrong"}, {"Authorization": ""}):
        with pytest.raises(WebSocketDisconnect), client.websocket_connect(f"{API}/web-requests/{request_id}/tunnel", headers=headers) as ws:
            ws.receive_bytes()
    thread.join(5)
    assert "in time" in answers[0]
    assert data(client.get(f"{API}/web-requests/next", params={"wait": 0})) is None  # given up: not handed out anymore
