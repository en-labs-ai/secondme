"""Background server: auto-start on demand, single instance, start at login, stop (no real processes/registry)."""

import io
import json
import random
import socket
import sys

from conftest import API, data
from secondme.infrastructure.services import background


def test_ensure_running_starts_only_local_servers(monkeypatch):
    spawned = []
    state = {"up": False}
    monkeypatch.setattr(background, "is_running", lambda url, timeout=1.0: state["up"])

    def fake_spawn(port=None):
        spawned.append(port)
        state["up"] = True

    monkeypatch.setattr(background, "spawn", fake_spawn)
    assert background.ensure_running("https://secondme.company.com") is False and spawned == []  # never remote
    assert background.ensure_running("http://127.0.0.1:8765", wait=2) is True and spawned == [8765]
    assert background.ensure_running("http://127.0.0.1:8765") is True and spawned == [8765]  # already up


def test_launch_command_has_no_console():
    command = background.launch_command()
    assert command[-3:] == ["-m", "secondme.desktop", "--background"]
    if sys.platform == "win32" and command[0].lower().endswith(("python.exe", "pythonw.exe")):
        assert command[0].lower().endswith("pythonw.exe")


def test_single_instance_lock():
    first = background.acquire_instance_lock()
    assert first is not None
    try:
        assert background.acquire_instance_lock() is None  # a second background server must not start
    finally:
        first.close()
    again = background.acquire_instance_lock()
    assert again is not None
    again.close()


def test_background_api_autostart_and_stop(client, monkeypatch):
    calls = []
    monkeypatch.setattr(background, "set_autostart", lambda enabled: calls.append(enabled) or "test")
    monkeypatch.setattr(background, "autostart_enabled", lambda: bool(calls and calls[-1]))

    status = data(client.get(f"{API}/system/background"))
    assert status["background"] is False and status["autostart"] is False and "--background" in status["command"]
    assert data(client.put(f"{API}/system/background/autostart", json={"enabled": True}))["autostart"] is True
    assert calls == [True]

    # this test process isn't a background server: stop is refused
    assert client.post(f"{API}/system/background/stop").status_code == 400
    stopped = []
    monkeypatch.setattr(background, "STOP_SERVER", lambda: stopped.append(True))
    assert data(client.post(f"{API}/system/background/stop"))["stopping"] is True and stopped == [True]


def test_prompt_hook_never_waits_for_the_server(monkeypatch):
    from secondme import hooks
    from secondme.client import ClientConfig

    waits = []
    monkeypatch.setattr(ClientConfig, "load", classmethod(lambda cls: cls(server="http://127.0.0.1:1", token="t")))
    monkeypatch.setattr(background, "is_running", lambda url, timeout=1.0: False)
    monkeypatch.setattr(background, "ensure_running", lambda url, wait=25.0: waits.append(wait) or False)
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(json.dumps({"prompt": "hi", "cwd": "x"}).encode())))
    assert hooks.main(["prompt"]) == 0 and waits == [0]


def _taken(address="127.0.0.1"):
    """A port in use. Below the ports the system hands out by itself: there other programs could take the next one."""
    while True:
        port = random.randint(20000, 30000)
        if all(background.port_free(p) for p in range(port, port + 5)):
            break
    sock = socket.socket()
    sock.bind((address, port))
    sock.listen()
    return sock, port


def _forget_app():
    background.app_file().unlink(missing_ok=True)


def test_a_taken_port_is_seen_and_the_next_free_one_is_kept(monkeypatch):
    monkeypatch.setattr(background, "is_running", lambda url, timeout=1.0: False)
    for address in ("127.0.0.1", "0.0.0.0"):
        _forget_app()
        other, wanted = _taken(address)
        with other:
            assert not background.port_free(wanted)
            port = background.find_port(wanted)
            assert port != wanted and background.port_free(port)
            background.write_app(port)
            assert background.find_port(wanted) == port
        assert background.find_port(wanted) == port  # free again: SecondMe stays where the others know it
        assert background.find_port(wanted, fixed=True) == wanted  # unless the person chose the port
    _forget_app()


def test_a_running_secondme_is_used_wherever_it_is(monkeypatch):
    sock, port = _taken()
    monkeypatch.setattr(background, "is_running", lambda url, timeout=1.0: url.endswith(f":{port}"))
    with sock:
        background.write_app(port)
        assert background.find_port(8765, fixed=True) == port  # one server for one data folder
        assert json.loads(background.app_file().read_text("utf-8"))["command"] == background.launch_command()
    _forget_app()


def test_clients_follow_a_local_server_to_its_new_port(monkeypatch):
    from secondme.client import ApiClient, ClientConfig

    background.write_app(8799)
    up = {"http://127.0.0.1:8799"}
    monkeypatch.setattr(background, "is_running", lambda url, timeout=1.0: url in up)
    monkeypatch.setenv("SECONDME_SERVER", "http://127.0.0.1:8765/")
    config = ClientConfig.load()
    assert config.server == "http://127.0.0.1:8799"
    assert background.ensure_running("http://127.0.0.1:8765") is True  # nothing is started
    api = ApiClient(ClientConfig(server="http://127.0.0.1:8765", token="t"))
    api.follow()
    assert str(api._http.base_url).rstrip("/") == "http://127.0.0.1:8799"
    up.add("http://127.0.0.1:8765")
    assert ClientConfig.load().server == "http://127.0.0.1:8765"  # its own address answers: used
    assert background.where_now("https://secondme.company.com") == "https://secondme.company.com"
    _forget_app()
    up.clear()
    assert ClientConfig.load().server == "http://127.0.0.1:8765"
