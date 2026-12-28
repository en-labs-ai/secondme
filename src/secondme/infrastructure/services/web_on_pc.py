"""The internet through the person's own computer, for a shared server that has no internet access itself.

  tunnel  For services with keys (web search, GitHub, Google...): the server opens an encrypted connection to the
          service, and the computer only passes the encrypted bytes on. The keys stay on the server: the computer
          can't read them, and the server checks the service's certificate itself. Only to INTERNET_HOSTS.
  fetch   Any public web page: the computer reads it and sends its text. No key is involved.

On the server:    InternetOverPc and PcWebFetcher give the work to WebRelay; SocketStream is the server's tunnel end.
On the computer:  serve() (started with the desktop app's runner) takes the work and does it.
"""

from __future__ import annotations

import asyncio
import threading
from dataclasses import asdict

import anyio
import httpcore
import httpx
from anyio.abc import ByteStream
from httpcore._backends.anyio import AnyIOBackend, AnyIOStream
from loguru import logger
from starlette.websockets import WebSocket, WebSocketDisconnect

from secondme.application.common.interfaces import IWebFetcher, PageInfo
from secondme.application.web.relay import WebRelay
from secondme.infrastructure.services.tls import system_context
from secondme.infrastructure.services.web_fetcher import HttpWebFetcher

# The services SecondMe uses on the internet. A computer opens a tunnel to nothing else, whatever the server asks for;
# the server connects to every other address (e.g. a company's own GitHub) directly.
INTERNET_HOSTS = frozenset({
    "html.duckduckgo.com", "duckduckgo.com", "api.tavily.com", "api.search.brave.com", "commons.wikimedia.org",
    "api.github.com", "raw.githubusercontent.com", "dev.azure.com",
    "oauth2.googleapis.com", "openidconnect.googleapis.com", "www.googleapis.com", "gmail.googleapis.com",
    "places.googleapis.com", "weather.googleapis.com", "www.youtube.com",
    "login.microsoftonline.com", "graph.microsoft.com", "nominatim.openstreetmap.org",
})


def through_pc(host: str) -> bool:
    return host in INTERNET_HOSTS or host.endswith(".visualstudio.com")  # Azure DevOps: one address per organization


# ---- on the server -------------------------------------------------------------------------------


class InternetOverPc(httpx.AsyncBaseTransport):
    """httpx transport: connections to internet services go through the computer of the person who is asking."""

    def __init__(self, relay: WebRelay, verify=True):
        # No connection is kept for the next request: that one may be another person's.
        self._http = httpx.AsyncHTTPTransport(verify=verify, limits=httpx.Limits(max_connections=None, max_keepalive_connections=0))
        self._http._pool._network_backend = _Backend(relay)

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        try:
            return await self._http.handle_async_request(request)
        except httpx.ConnectError as exc:
            if str(exc) or not through_pc(request.url.host):
                raise
            raise httpx.ConnectError(f"the network of your computer doesn't allow {request.url.host}") from exc


class _Backend(AnyIOBackend):
    def __init__(self, relay: WebRelay):
        self._relay = relay

    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        if not through_pc(host) or port != 443:
            return await super().connect_tcp(host, port, timeout, local_address, socket_options)
        try:
            return AnyIOStream(await asyncio.wait_for(self._relay.ask("connect", host=host), timeout))
        except TimeoutError as exc:
            raise httpcore.ConnectTimeout("your computer took too long to connect") from exc
        except RuntimeError as exc:
            raise httpcore.ConnectError(str(exc)) from exc


class SocketStream(ByteStream):
    """The server's end of a tunnel: the WebSocket a computer opened, as a plain stream of bytes."""

    def __init__(self, websocket: WebSocket):
        self._socket = websocket
        self._rest = b""
        self.closed = asyncio.Event()

    async def receive(self, max_bytes: int = 65536) -> bytes:
        while not self._rest:
            try:
                self._rest = await self._socket.receive_bytes()
            except (WebSocketDisconnect, RuntimeError) as exc:
                raise anyio.EndOfStream from exc
        part, self._rest = self._rest[:max_bytes], self._rest[max_bytes:]
        return part

    async def send(self, item: bytes) -> None:
        try:
            await self._socket.send_bytes(item)
        except (WebSocketDisconnect, RuntimeError) as exc:
            raise anyio.BrokenResourceError from exc

    async def send_eof(self) -> None:
        pass

    async def aclose(self) -> None:
        if not self.closed.is_set():
            self.closed.set()
            try:
                await self._socket.close()
            except (WebSocketDisconnect, RuntimeError):
                pass  # the computer closed it first


class PcWebFetcher(IWebFetcher):
    def __init__(self, relay: WebRelay):
        self._relay = relay

    async def fetch(self, url: str) -> PageInfo:
        try:
            return PageInfo(**await self._relay.ask("fetch", url=url))
        except RuntimeError as exc:
            return PageInfo(url=url, ok=False, error=str(exc))


# ---- on the person's computer --------------------------------------------------------------------


def serve(api, stop: threading.Event) -> None:
    """Do the server's web requests for this person until *stop* is set, several at the same time."""
    loop = asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, name="secondme-web-work", daemon=True).start()
    while not stop.is_set():
        try:
            request = api.get("/web-requests/next", wait=20)
        except Exception as exc:  # unreachable, or a server older than 1.8.0
            logger.warning(f"No web requests from the server ({exc}); trying again")
            stop.wait(10)
            continue
        if request:
            asyncio.run_coroutine_threadsafe(_answer(api, request), loop)
    loop.call_soon_threadsafe(loop.stop)


async def _answer(api, request: dict) -> None:
    body = {}
    try:
        if request["action"] == "connect":
            await _tunnel(api, request["id"], request["host"])
            return  # the tunnel itself was the answer
        if request["action"] == "fetch":
            # Only public pages: the server can't look into this computer or its network.
            body["result"] = asdict(await HttpWebFetcher(allow_private=False).fetch(request["url"]))
        else:
            body["error"] = "Update the SecondMe desktop app: it doesn't know this kind of web request"
    except Exception as exc:
        body["error"] = f"{type(exc).__name__}: {exc}"[:500]
    try:
        await asyncio.to_thread(api.post, f"/web-requests/{request['id']}/result", body)
    except Exception as exc:
        logger.warning(f"Could not send a web result: {exc}")


async def _tunnel(api, request_id: str, host: str) -> None:
    """Connect to the service and pass the encrypted bytes between it and the server, until one of them is done."""
    from websockets.asyncio.client import connect

    if not through_pc(host):
        raise PermissionError(f"{host} is not a service SecondMe uses")
    reader, writer = await asyncio.wait_for(_open(host), 15)
    try:
        server = api.config.server
        url = f"ws{server.removeprefix('http')}/api/v1/web-requests/{request_id}/tunnel"
        async with connect(url, additional_headers={"Authorization": f"Bearer {api.config.token}"}, compression=None,
                           max_size=None, open_timeout=15, ssl=system_context() if server.startswith("https") else None) as socket:

            async def to_service() -> None:
                async for data in socket:
                    writer.write(data)
                    await writer.drain()

            async def to_server() -> None:
                while data := await reader.read(65536):
                    await socket.send(data)

            both = [asyncio.create_task(to_service()), asyncio.create_task(to_server())]
            await asyncio.wait(both, return_when=asyncio.FIRST_COMPLETED)
            for task in both:
                task.cancel()
            await asyncio.gather(*both, return_exceptions=True)
    finally:
        writer.close()


async def _open(host: str):
    return await asyncio.open_connection(host, 443, happy_eyeballs_delay=0.25)
