"""WS /api/v1/web-requests/{request_id}/tunnel - the desktop app opened a connection to an internet service for its person."""

from fastapi import FastAPI, WebSocket

from corewishlib.exceptions import CommonException

from secondme.infrastructure.config.settings import settings
from secondme.infrastructure.services.web_on_pc import SocketStream


def register(app: FastAPI):
    @app.websocket(f"{settings.API_PREFIX}/web-requests/{{request_id}}/tunnel")
    async def web_tunnel(websocket: WebSocket, request_id: str):
        """Only with an access token in the header, and only for a request of that same person."""
        container = websocket.app.state.container
        token = websocket.headers.get("authorization", "").removeprefix("Bearer ")
        try:
            user = await container.identity.authenticate(token)
        except CommonException:
            await websocket.close(1008)
            return
        await websocket.accept()
        stream = SocketStream(websocket)
        try:
            container.web_relay.answer(request_id, user.id, stream, "")
        except CommonException:
            await websocket.close(1008)
            return
        await stream.closed.wait()
