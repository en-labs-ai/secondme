"""GET /code/models - the configured models the VS Code chat can use."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.code.queries.list_models import ListCodeModelsQuery

router = APIRouter(prefix="/code", tags=["code"])


@router.get("/models")
async def list_models(request: Request):
    data = await request.app.state.container.mediator.send(ListCodeModelsQuery())
    return success_response(message="Models", data=data)
