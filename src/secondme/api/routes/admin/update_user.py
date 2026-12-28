"""PATCH /admin/users/{user_id} - Update user."""

from fastapi import APIRouter, Request

from corewishlib.exceptions import AuthorizationException
from corewishlib.responses import success_response

from secondme.api.dependencies.identity import identity_service, require_admin
from secondme.application.identity.dto import UserFlagsDTO

router = APIRouter(prefix="/admin", tags=["workspaces"])


@router.patch("/users/{user_id}")
async def update_user(user_id: str, payload: UserFlagsDTO, request: Request):
    require_admin()
    if user_id == request.state.user.id and payload.is_active is False:
        raise AuthorizationException("You can't deactivate yourself")
    identity = identity_service(request)
    if payload.email is not None or payload.name is not None:
        await identity.rename_user(user_id, payload.email, payload.name)
    user = await identity.set_user_flags(user_id, payload.is_active, payload.is_admin)
    return success_response(message="User updated", data={"id": user.id, "is_active": user.is_active, "is_admin": user.is_admin})
