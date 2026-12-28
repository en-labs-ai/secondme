"""PUT /admin/search - admin: choose the web search (and its API key) for everyone."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.web.commands.set_search_settings import SetSearchSettingsCommand
from secondme.application.web.dto import SearchSettingsDTO

router = APIRouter(prefix="/admin", tags=["workspaces"])


@router.put("/search")
async def set_search_settings(payload: SearchSettingsDTO, request: Request):
    data = await request.app.state.container.mediator.send(SetSearchSettingsCommand(**payload.model_dump()))
    return success_response(message="Web search saved", data=data)
