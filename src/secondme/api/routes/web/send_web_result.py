"""POST /web-requests/{request_id}/result - the desktop app sends what it found."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.web.commands.send_web_result import SendWebResultCommand
from secondme.application.web.dto import WebResultDTO

router = APIRouter(prefix="/web-requests", tags=["web"])


@router.post("/{request_id}/result")
async def send_web_result(request_id: str, payload: WebResultDTO, request: Request):
    data = await request.app.state.container.mediator.send(SendWebResultCommand(request_id=request_id, **payload.model_dump()))
    return success_response(message="Result received", data=data)
