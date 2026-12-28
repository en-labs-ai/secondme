"""GET /admin/email/certificate - admin: the certificate the mail server shows."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.identity.queries.get_email_certificate import GetEmailCertificateQuery

router = APIRouter(prefix="/admin", tags=["workspaces"])


@router.get("/email/certificate")
async def get_email_certificate(request: Request):
    data = await request.app.state.container.mediator.send(GetEmailCertificateQuery())
    return success_response(message="Certificate", data=data)
