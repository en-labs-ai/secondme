"""POST /auth/set-password - Public: the mailed link + a new password -> signed in (register, invitation, reset)."""

from fastapi import APIRouter, Request, Response

from corewishlib.responses import success_response

from secondme.api.dependencies.identity import identity_service, set_session_cookie, user_view
from secondme.application.identity.dto import SetPasswordDTO

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/set-password")
async def set_password(payload: SetPasswordDTO, request: Request, response: Response):
    identity = identity_service(request)
    user = await identity.set_password(payload.token, payload.password)
    token = identity.session_token(user)
    set_session_cookie(request, response, token)
    return success_response(message="Password saved", data={"user": user_view(user), "token": token})
