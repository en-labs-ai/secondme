"""POST /auth/password - Change password."""

from fastapi import APIRouter, Request, Response

from corewishlib.responses import success_response

from secondme.api.dependencies.identity import identity_service, set_session_cookie
from secondme.application.identity.dto import PasswordDTO

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/password")
async def change_password(payload: PasswordDTO, request: Request, response: Response):
    identity = identity_service(request)
    await identity.change_password(request.state.user, payload.current, payload.new)
    set_session_cookie(request, response, identity.session_token(request.state.user))  # stay signed in here, others are out
    return success_response(message="Password changed")
