"""POST /auth/forgot-password - Public: mail a link to choose a new password. The answer never tells if an account exists."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.api.dependencies.identity import identity_service
from secondme.application.identity.dto import EmailAddressDTO

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/forgot-password")
async def forgot_password(payload: EmailAddressDTO, request: Request):
    await identity_service(request).forgot_password(payload.email)
    return success_response(message="Check your inbox")
