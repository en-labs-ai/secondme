"""GET /admin/email - admin: the mail server SecondMe sends its mails with."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.identity.queries.get_email_settings import GetEmailSettingsQuery

router = APIRouter(prefix="/admin", tags=["workspaces"])


@router.get("/email")
async def get_email_settings(request: Request):
    data = await request.app.state.container.mediator.send(GetEmailSettingsQuery())
    return success_response(message="Email server", data=data)
