"""HostRunner - the desktop app runs worker agents for a shared SecondMe server on this computer, by itself.

Sign in once: in the window when the app was built for a server (SHARED_SERVER), else in Settings > Shared server.
From then on the runner starts with SecondMe, also at login when "Start at login" is on, so `secondme-client runner` is
never needed. The connection is kept in <home>/runner.json. Someone who already ran `secondme-client login` to a shared
server is served too.

"use_data" in runner.json: this computer works with the shared server's data instead of its own. The window
opens the server, and client.json points Claude Code, the hooks and VS Code to it.
"""

from __future__ import annotations

import json
import platform
import threading
from collections.abc import Callable
from pathlib import Path
from urllib.parse import urlparse

import httpx
from loguru import logger

from secondme.application.common.interfaces import IHostRunner
from secondme.infrastructure.config.settings import settings
from secondme.infrastructure.services.background import is_local
from secondme.infrastructure.services.tls import system_context


class HostRunner(IHostRunner):
    def __init__(self, home_dir: Path, local_port: int, is_server: bool = False, serve: Callable | None = None,
                 transport: httpx.AsyncBaseTransport | None = None):
        self._home = home_dir
        self._file = home_dir / "runner.json"
        self._local_port = local_port
        self._available = not is_server  # a shared server has no "this computer"
        self._serve = serve or _serve  # (config, stop, on_online) -> None; replaced in tests
        self._transport = transport
        self._thread: threading.Thread | None = None
        self._stop: threading.Event | None = None
        self._state, self._error = "off", ""

    # ---- connection --------------------------------------------------------------------------

    def config(self) -> dict | None:
        """{server, token, name} of the shared server to serve, or None."""
        saved = _read(self._file)
        if saved.get("disabled"):
            return None
        if saved.get("server") and saved.get("token"):
            return saved
        client = _read(self._home / "client.json")  # `secondme-client login` to a shared server
        if client.get("server") and client.get("token") and not self._is_local(client["server"]):
            return {"server": client["server"].rstrip("/"), "token": client["token"], "name": platform.node()}
        return None

    def status(self) -> dict:
        config = self.config() if self._available else None
        return {"available": self._available, "connected": config is not None,
                "server": (config or {}).get("server", ""), "name": (config or {}).get("name", ""),
                "use_data": bool(shared_server(self._home)) if self._available else False,
                "state": self._state if config else "off", "error": self._error if config else ""}

    async def connect(self, server: str, email: str = "", password: str = "", token: str = "",
                      use_data: bool = False) -> dict:
        if not self._available:
            raise ValueError("A shared server runs no worker agents itself")
        server = server.strip().rstrip("/")
        if not server.startswith(("http://", "https://")):
            raise ValueError("The server address starts with http:// or https://")
        if self._is_local(server):
            raise ValueError("That is this SecondMe: its worker agents already run on this computer")
        # The system's certificates: a company server often has one from the company's own CA.
        async with httpx.AsyncClient(base_url=server, timeout=30, transport=self._transport, verify=system_context()) as http:
            try:
                if not token:
                    login = await http.post("/api/v1/auth/login", json={"email": email, "password": password})
                    if login.status_code != 200:
                        raise ValueError(f"Sign-in failed: {_message(login)}")
                    session = {"Authorization": f"Bearer {login.json()['data']['token']}"}
                    created = await http.post("/api/v1/auth/tokens", headers=session,
                                              json={"name": f"runner · {platform.node()}"})
                    if created.status_code != 200:
                        raise ValueError(f"Could not create a token: {_message(created)}")
                    token = created.json()["data"]["token"]
                me = await http.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
            except httpx.HTTPError as exc:
                raise ValueError(f"Can't reach {server}: {exc}") from exc
        if me.status_code != 200:
            raise ValueError(f"The server refused the token: {_message(me)}")
        save_connection(self._home, server, token, use_data)
        self.stop()
        self.start()
        return self.status()

    def disconnect(self) -> dict:
        self.stop()
        use_shared_data(self._home, False)
        _write(self._file, {"disabled": True})  # also keeps a `secondme-client login` from starting it again
        self.start()  # notices when this computer is connected again
        return self.status()

    # ---- the background thread ---------------------------------------------------------------

    def start(self) -> None:
        """Serve the connected shared server in a background thread, also one that is connected later."""
        if not self._available or (self._thread is not None and self._thread.is_alive()):
            return
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._watch, args=(self._stop,), name="secondme-runner", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._stop is not None:
            self._stop.set()
        self._thread, self._stop = None, None
        self._state, self._error = "off", ""

    def _watch(self, stop: threading.Event) -> None:
        """The window (another process) saves the connection too, so look at it now and then."""
        current, serving = None, threading.Event()
        while not stop.is_set():
            config = self.config()
            wanted = (config["server"], config["token"]) if config else None
            if wanted != current:
                serving.set()  # ends the previous connection
                current, serving = wanted, threading.Event()
                if config:
                    self._state, self._error = "connecting", ""
                    threading.Thread(target=self._loop, args=(config, serving), name="secondme-runner-serve", daemon=True).start()
            stop.wait(3)
        serving.set()

    def _loop(self, config: dict, stop: threading.Event) -> None:
        def online(_runner: dict) -> None:
            if not stop.is_set():
                self._state, self._error = "online", ""

        while not stop.is_set():
            try:
                self._serve(config, stop, online)
            except Exception as exc:  # unreachable server, revoked token...: show it, try again
                if stop.is_set():
                    return
                logger.warning(f"Runner for {config['server']} stopped: {exc}")
                self._state, self._error = "error", f"{type(exc).__name__}: {str(exc)[:300]}"
                stop.wait(30)

    def _is_local(self, server: str) -> bool:
        url = urlparse(server)
        return url.hostname in ("127.0.0.1", "localhost", "::1") and (url.port or 80) == self._local_port


def shared_server(home: Path) -> str:
    """The shared server whose data this computer uses; "" = its own data."""
    saved = _read(home / "runner.json")
    if not saved:  # nothing chosen yet: the server this app was built for
        return settings.SHARED_SERVER.rstrip("/")
    return saved.get("server", "") if saved.get("use_data") else ""


def has_shared_server(home: Path) -> bool:
    return bool(_read(home / "runner.json").get("server") or settings.SHARED_SERVER)


def save_connection(home: Path, server: str, token: str, use_data: bool) -> None:
    use_shared_data(home, False)  # another server before this one: its sign-in goes first
    _write(home / "runner.json", {"server": server, "token": token, "name": platform.node()})
    use_shared_data(home, use_data)


def saved_token(home: Path, server: str) -> str:
    """This computer's access token for *server*, if the server accepts it; "" = the person has to sign in."""
    saved, client = _read(home / "runner.json"), _read(home / "client.json")
    connected = saved.get("server") == server and bool(saved.get("token"))
    if connected:
        token = saved["token"]
    elif client.get("server") == server or is_local(client.get("server", "")):
        token = client.get("token", "")  # this computer's own token works there too once its data was moved to the server
    else:
        token = ""  # another server's token: not for this one
    if not token:
        return ""
    try:
        me = httpx.get(f"{server}/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"}, timeout=15, verify=system_context())
    except httpx.HTTPError:
        return ""
    if me.status_code != 200:
        return ""
    if not connected:
        save_connection(home, server, token, use_data=True)
    return token


def use_shared_data(home: Path, on: bool) -> None:
    """Switch between the connected shared server's data and this computer's own. Nothing is copied or deleted."""
    saved = _read(home / "runner.json")
    server = saved.get("server") or settings.SHARED_SERVER.rstrip("/")
    if not server or bool(shared_server(home)) == on:
        return
    if not saved.get("token"):  # not signed in there yet: only remember the choice
        _write(home / "runner.json", {"server": server, "use_data": on})
        return
    _write(home / "runner.json", {**saved, "use_data": on})
    client, own = home / "client.json", home / "client.own.json"  # own: the sign-in to this computer's SecondMe
    if on:
        if client.exists():
            client.replace(own)
        _write(client, {"server": saved["server"], "token": saved["token"], "workspace": ""})
    elif own.exists():
        own.replace(client)
    else:
        client.unlink(missing_ok=True)


def _serve(config: dict, stop: threading.Event, on_online: Callable) -> None:
    from secondme.client import ApiClient, ClientConfig
    from secondme.runner import run

    api = ApiClient(ClientConfig(server=config["server"], token=config["token"]))
    run(api, config.get("name") or platform.node(), [Path.home().resolve()], stop=stop, on_online=on_online)


def _read(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    try:
        path.chmod(0o600)  # holds an access token
    except OSError:
        pass


def _message(response: httpx.Response) -> str:
    try:
        body = response.json()
        return str(body.get("detail") or body.get("message") or response.status_code)
    except ValueError:
        return f"HTTP {response.status_code}"
