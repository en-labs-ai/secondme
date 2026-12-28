"""GET /web-requests/next - long-poll: what the desktop app should get from the internet for its person, or null."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.web.queries.get_next_web_request import GetNextWebRequestQuery

router = APIRouter(prefix="/web-requests", tags=["web"])


@router.get("/next")
async def get_next_web_request(request: Request, wait: float = 20):
    data = await request.app.state.container.mediator.send(GetNextWebRequestQuery(wait=wait))
    return success_response(message="Web request" if data else "Idle", data=data)
