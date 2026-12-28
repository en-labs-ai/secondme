"""GET /admin/search - admin: the web search everyone uses."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.web.queries.get_search_settings import GetSearchSettingsQuery

router = APIRouter(prefix="/admin", tags=["workspaces"])


@router.get("/search")
async def get_search_settings(request: Request):
    data = await request.app.state.container.mediator.send(GetSearchSettingsQuery())
    return success_response(message="Web search", data=data)
