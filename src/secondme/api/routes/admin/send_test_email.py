"""POST /admin/email/test - admin: send a test mail."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.identity.commands.send_test_email import SendTestEmailCommand
from secondme.application.identity.dto import EmailAddressDTO

router = APIRouter(prefix="/admin", tags=["workspaces"])


@router.post("/email/test")
async def send_test_email(payload: EmailAddressDTO, request: Request):
    data = await request.app.state.container.mediator.send(SendTestEmailCommand(to=payload.email))
    return success_response(message="Test email sent", data=data)
