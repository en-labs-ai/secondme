"""Request DTOs for the identity feature (validated by FastAPI, mapped to commands/queries)."""

from pydantic import BaseModel, Field


class CredentialsDTO(BaseModel):
    email: str = Field(min_length=3, max_length=320)
    password: str = Field(min_length=1, max_length=200)
    name: str = ""


class PasswordDTO(BaseModel):
    current: str
    new: str = Field(min_length=8, max_length=200)


class TokenDTO(BaseModel):
    name: str = Field(default="token", max_length=120)


class WorkspaceDTO(BaseModel):
    name: str = Field(min_length=1, max_length=200)


class MemberDTO(BaseModel):
    email: str
    role: str = "editor"


class NewUserDTO(BaseModel):
    email: str
    password: str = Field(default="", max_length=200)  # empty: the person gets a mail to choose one
    name: str = ""
    is_admin: bool = False


class SignupDTO(BaseModel):
    email: str = Field(min_length=3, max_length=320)
    name: str = Field(default="", max_length=200)


class EmailAddressDTO(BaseModel):
    email: str = Field(min_length=3, max_length=320)


class CertificateDTO(BaseModel):
    pem: str = Field(max_length=20_000)


class SetPasswordDTO(BaseModel):
    token: str = Field(max_length=4000)
    password: str = Field(min_length=8, max_length=200)


class EmailSettingsDTO(BaseModel):
    host: str = Field(default="", max_length=255)
    port: int = Field(default=25, ge=1, le=65535)
    sender_name: str = Field(default="", max_length=120)
    sender_email: str = Field(default="", max_length=320)
    username: str = Field(default="", max_length=320)
    password: str = Field(default="", max_length=500)
    signup_domains: str = Field(default="", max_length=1000)
    clear: bool = False


class UserFlagsDTO(BaseModel):
    is_active: bool | None = None
    is_admin: bool | None = None
    email: str | None = Field(default=None, max_length=320)
    name: str | None = Field(default=None, max_length=200)
