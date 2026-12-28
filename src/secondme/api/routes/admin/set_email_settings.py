"""PUT /admin/email - admin: store the mail server and the email domains that may register."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.identity.commands.set_email_settings import SetEmailSettingsCommand
from secondme.application.identity.dto import EmailSettingsDTO

router = APIRouter(prefix="/admin", tags=["workspaces"])


@router.put("/email")
async def set_email_settings(payload: EmailSettingsDTO, request: Request):
    data = await request.app.state.container.mediator.send(SetEmailSettingsCommand(**payload.model_dump()))
    return success_response(message="Email server saved", data=data)
