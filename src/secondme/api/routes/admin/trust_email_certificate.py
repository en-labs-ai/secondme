"""PUT /admin/email/certificate - admin: trust the mail server's own certificate."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.application.identity.commands.trust_email_certificate import TrustEmailCertificateCommand
from secondme.application.identity.dto import CertificateDTO

router = APIRouter(prefix="/admin", tags=["workspaces"])


@router.put("/email/certificate")
async def trust_email_certificate(payload: CertificateDTO, request: Request):
    data = await request.app.state.container.mediator.send(TrustEmailCertificateCommand(pem=payload.pem))
    return success_response(message="Certificate trusted", data=data)
