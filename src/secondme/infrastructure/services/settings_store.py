"""DbSettingsStore — model providers and AI defaults of the *current workspace*.

Providers live in the `providers` table (API keys encrypted with AES-GCM, bound to
the provider id); defaults live in workspaces.settings. Everything is read through
the request scope, so each workspace has its own providers and keys, plus the ones an
administrator shares with everyone. A workspace without a default uses the first shared one.
Only administrators change a shared provider: whoever sets its address receives everyone's prompts.
"""

from __future__ import annotations

from uuid import uuid4

from sqlalchemy import or_, select

from corewishlib.utils import utc_now_naive

from secondme.application.common.interfaces import ISettingsStore
from secondme.application.common.scope import current_scope
from secondme.infrastructure.database.models import ProviderModel, WorkspaceModel
from secondme.infrastructure.security import decrypt_secret, encrypt_secret
from secondme.infrastructure.services.tls import TLS_MODES, custom_context, describe_pem

PROVIDER_TYPES = ("anthropic", "openai")
SCALAR_KEYS = ("default_provider_id", "enrich_provider_id", "ai_max_iterations", "embedding_provider_id",
               "embedding_model", "image_provider_id", "image_model", "search_provider", "search_url", "audit_retention_days",
               "verify_answers")
PROVIDER_KEYS = ("default_provider_id", "enrich_provider_id", "embedding_provider_id", "image_provider_id")


class DbSettingsStore(ISettingsStore):
    def __init__(self, session_factory):
        self._session_factory = session_factory

    def get(self) -> dict:
        scope = current_scope()
        workspace_id = scope.workspace_id
        with self._session_factory() as session:
            workspace = session.get(WorkspaceModel, workspace_id)
            rows = session.scalars(select(ProviderModel).where(_usable(workspace_id))
                                   .order_by(ProviderModel.created_at)).all()
            providers = [{"id": r.id, "name": r.name, "type": r.type, "model": r.model, "base_url": r.base_url,
                          "api_key": _safe_decrypt(r.api_key_enc, r.id), "tls_mode": r.tls_mode or "system",
                          "ca_pem": r.ca_pem or "", "ca_info": _ca_info(r.ca_pem),
                          "shared": bool(r.shared), "own": r.workspace_id == workspace_id,
                          "can_edit": _can_edit(r, scope)} for r in rows]
            stored = dict(workspace.settings or {}) if workspace else {}
        ids = {p["id"] for p in providers}
        for key in PROVIDER_KEYS:  # a shared provider can be removed while other workspaces still point to it
            if stored.get(key) not in ids:
                stored[key] = ""
        inherited = "" if stored["default_provider_id"] else next((p["id"] for p in providers if p["shared"]), "")
        return {
            "providers": providers,
            "default_provider_id": stored["default_provider_id"] or inherited,
            "default_inherited": bool(inherited),  # nothing chosen here: the shared default
            "enrich_provider_id": stored.get("enrich_provider_id") or "",
            "ai_max_iterations": int(stored.get("ai_max_iterations") or 8),
            "embedding_provider_id": stored.get("embedding_provider_id") or "",
            "embedding_model": stored.get("embedding_model") or "",
            "image_provider_id": stored.get("image_provider_id") or "",
            "image_model": stored.get("image_model") or "",
            "search_provider": stored.get("search_provider") or "",
            "search_url": stored.get("search_url") or "",
            "audit_retention_days": int(stored.get("audit_retention_days") or 3),
            "verify_answers": str(stored.get("verify_answers", "true")).lower() != "false",
            "search_api_key": _safe_decrypt(stored.get("search_api_key_enc", ""), "search:" + workspace_id),
            # public Google APIs (YouTube, Places, Weather); private data (Gmail, Drive, Calendar) uses sign-in
            "google_api_key": _safe_decrypt(stored.get("google_api_key_enc", ""), "gapi:" + workspace_id),
            "google_maps_api_key": _safe_decrypt(stored.get("google_maps_api_key_enc", ""), "gmaps:" + workspace_id),
        }

    def update(self, changes: dict) -> dict:
        workspace_id = current_scope().workspace_id
        with self._session_factory() as session:
            workspace = session.get(WorkspaceModel, workspace_id)
            ids = set(session.scalars(select(ProviderModel.id).where(_usable(workspace_id))).all())
            values = dict(workspace.settings or {})
            for key in SCALAR_KEYS:
                value = changes.get(key)
                if value is None:
                    continue
                if key.endswith("_provider_id") and value and value not in ids:
                    raise ValueError(f"Unknown provider id: {value}")
                if key == "search_provider" and value not in ("", "duckduckgo", "searxng", "tavily", "brave"):
                    raise ValueError("search_provider must be duckduckgo, searxng, tavily or brave")
                values[key] = max(1, min(int(value), 30)) if key == "ai_max_iterations" else str(value).strip()
            for name, context in (("google_api_key", "gapi:"), ("google_maps_api_key", "gmaps:")):
                if changes.get(name):
                    values[f"{name}_enc"] = encrypt_secret(changes[name].strip(), context + workspace_id)
                elif changes.get(f"clear_{name}"):
                    values[f"{name}_enc"] = ""
            if changes.get("search_api_key"):
                values["search_api_key_enc"] = encrypt_secret(changes["search_api_key"].strip(), "search:" + workspace_id)
            elif changes.get("clear_search_api_key"):
                values["search_api_key_enc"] = ""
            workspace.settings = values  # reassign so the JSON column is marked dirty
            session.commit()
        return self.get()

    def upsert_provider(self, provider: dict) -> dict:
        if provider.get("type") not in PROVIDER_TYPES:
            raise ValueError(f"type must be one of {', '.join(PROVIDER_TYPES)}")
        if not (provider.get("model") or "").strip():
            raise ValueError("model is required")
        scope = current_scope()
        if provider.get("shared") and not scope.is_admin:
            raise ValueError(ADMIN_ONLY)
        with self._session_factory() as session:
            row = None
            if provider.get("id"):
                row = _editable(session, provider["id"], scope)
                if row is None:
                    raise ValueError("Unknown provider")
            if row is None:
                row = ProviderModel(id=str(uuid4()), workspace_id=scope.workspace_id, created_by=scope.user_id,
                                    created_at=utc_now_naive(), api_key_enc="", base_url="", name="", type="", model="")
                session.add(row)
                workspace = session.get(WorkspaceModel, scope.workspace_id)
                settings = dict(workspace.settings or {})
                if not settings.get("default_provider_id"):
                    settings["default_provider_id"] = row.id  # first provider becomes the default
                    workspace.settings = settings
            if provider.get("shared") is not None:
                row.shared = bool(provider["shared"])
            for key in ("type", "model", "base_url", "name"):
                if provider.get(key) is not None:
                    setattr(row, key, str(provider[key]).strip())
            if provider.get("tls_mode") is not None:
                mode = str(provider["tls_mode"]).strip() or "system"
                if mode not in TLS_MODES:
                    raise ValueError(f"tls_mode must be one of {', '.join(TLS_MODES)}")
                row.tls_mode = mode
            if provider.get("ca_pem") is not None:
                row.ca_pem = _valid_pem(provider["ca_pem"])
            if row.tls_mode == "custom" and not row.ca_pem:
                raise ValueError("Add the certificate to trust (fetch it from the server or paste the PEM)")
            if provider.get("api_key"):
                row.api_key_enc = encrypt_secret(provider["api_key"].strip(), row.id)
            elif provider.get("clear_api_key"):
                row.api_key_enc = ""
            row.name = row.name or f"{row.type} · {row.model}"
            session.commit()
            return {"id": row.id, "name": row.name, "type": row.type, "model": row.model, "base_url": row.base_url}

    def delete_provider(self, provider_id: str) -> None:
        scope = current_scope()
        with self._session_factory() as session:
            row = _editable(session, provider_id, scope)
            if row:
                session.delete(row)
            workspace = session.get(WorkspaceModel, scope.workspace_id)
            settings = dict(workspace.settings or {})
            for key in PROVIDER_KEYS:
                if settings.get(key) == provider_id:
                    settings[key] = ""
            workspace.settings = settings
            session.commit()


ADMIN_ONLY = "Only an administrator can share a model with everyone or change a shared one"


def _usable(workspace_id: str):
    return or_(ProviderModel.workspace_id == workspace_id, ProviderModel.shared.is_(True))


def _can_edit(row: ProviderModel, scope) -> bool:
    return scope.is_admin if row.shared else row.workspace_id == scope.workspace_id


def _editable(session, provider_id: str, scope) -> ProviderModel | None:
    """The provider if this person may change it; None if it doesn't exist for them."""
    row = session.scalars(select(ProviderModel).where(ProviderModel.id == provider_id, _usable(scope.workspace_id))).first()
    if row is not None and not _can_edit(row, scope):
        raise ValueError(ADMIN_ONLY)
    return row


def _safe_decrypt(token: str, context: str) -> str:
    try:
        return decrypt_secret(token, context)
    except Exception:
        return ""  # wrong SECRET_KEY: behave as "no key" rather than crash


def _valid_pem(pem: str) -> str:
    pem = (pem or "").strip()
    if not pem:
        return ""
    if "-----BEGIN CERTIFICATE-----" not in pem:
        raise ValueError("Paste a PEM certificate (-----BEGIN CERTIFICATE----- ...)")
    try:
        custom_context(pem)
    except Exception as exc:
        raise ValueError(f"That certificate can't be used: {exc}") from exc
    return pem + "\n"


def _ca_info(pem: str) -> dict | None:
    try:
        return describe_pem(pem) if pem else None
    except Exception:
        return None
