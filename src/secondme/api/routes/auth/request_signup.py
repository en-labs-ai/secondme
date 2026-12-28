"""POST /auth/request-signup - Public: mail a link that confirms the address and opens the new account."""

from fastapi import APIRouter, Request

from corewishlib.responses import success_response

from secondme.api.dependencies.identity import identity_service
from secondme.application.identity.dto import SignupDTO

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/request-signup")
async def request_signup(payload: SignupDTO, request: Request):
    await identity_service(request).request_signup(payload.email, payload.name)
    return success_response(message="Check your inbox")
