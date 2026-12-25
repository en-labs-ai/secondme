"""POST /brain/chat/stream - talk to the brain and watch it work: live steps (web search, tools, checks), then the answer."""

import asyncio
import json
from uuid import uuid4

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse

from corewishlib.exceptions import CommonException

from secondme.application.brain.commands import ChatCommand
from secondme.application.brain.dto import ChatDTO
from secondme.application.common import progress

router = APIRouter(prefix="/brain", tags=["brain"])

KEEP_ALIVE_SECONDS = 15  # nothing to report: say so this often, or a proxy cuts the connection


def _sse(event: dict) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False, default=str)}\n\n"


@router.post("/chat/stream")
async def chat_stream(payload: ChatDTO, request: Request):
    """Server-sent events: {"type": "start", "conversation_id"}, {"type": "progress", "kind", "message", ...} while
    working, then {"type": "done", "data"} or "error". Closing the stream (Stop button) stops the work."""
    queue: asyncio.Queue = asyncio.Queue()

    def sink(event: dict) -> None:
        if event.get("kind") != "heartbeat":
            queue.put_nowait({"type": "progress", **event})

    # Known from the start: a first message that is stopped still belongs to a chat that goes on.
    conversation_id = payload.conversation_id or str(uuid4())
    command = ChatCommand(message=payload.message, conversation_id=conversation_id, web=payload.web)
    token = progress.set_sink(sink)
    try:  # the task copies this context: the scope and the progress sink
        task = asyncio.create_task(request.app.state.container.mediator.send(command))
    finally:
        progress.reset_sink(token)

    async def events():
        getter = asyncio.ensure_future(queue.get())
        try:
            yield _sse({"type": "start", "conversation_id": conversation_id})
            while True:
                done, _ = await asyncio.wait({task, getter}, timeout=KEEP_ALIVE_SECONDS, return_when=asyncio.FIRST_COMPLETED)
                if not done:
                    yield ": ping\n\n"
                    continue
                if getter in done:
                    yield _sse(getter.result())
                    getter = asyncio.ensure_future(queue.get())
                    continue
                getter.cancel()
                while not queue.empty():
                    yield _sse(queue.get_nowait())
                try:
                    yield _sse({"type": "done", "data": task.result()})
                except CommonException as exc:
                    yield _sse({"type": "error", "status": exc.status_code, "message": str(exc.detail)})
                except Exception as exc:  # pragma: no cover - logged by the mediator
                    yield _sse({"type": "error", "status": 500, "message": f"{type(exc).__name__}: {str(exc)[:300]}"})
                return
        finally:
            getter.cancel()
            if not task.done():
                task.cancel()

    return StreamingResponse(events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
