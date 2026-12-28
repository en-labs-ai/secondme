"""POST /auth/session - Sign a browser in with an access token (the desktop app's window)."""

from fastapi import APIRouter, Request, Response

from corewishlib.responses import success_response

from secondme.api.dependencies.identity import identity_service, set_session_cookie, user_view

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/session")
async def open_session(request: Request, response: Response):
    user = request.state.user
    set_session_cookie(request, response, identity_service(request).session_token(user))
    return success_response(message="Signed in", data={"user": user_view(user)})
