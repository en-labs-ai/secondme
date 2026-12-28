"""The web search everyone uses: an admin sets it once. Kept in SECONDME_HOME/search.json, the API key encrypted."""

from __future__ import annotations

import json
from pathlib import Path

from secondme.application.common.interfaces import ISearchSettings, ISettingsStore
from secondme.infrastructure.security import decrypt_secret, encrypt_secret

_CONTEXT = "search:global"
PROVIDERS = ("", "duckduckgo", "searxng", "tavily", "brave")


class SearchSettings(ISearchSettings):
    def __init__(self, home_dir: Path, workspace_settings: ISettingsStore):
        self._file = Path(home_dir) / "search.json"
        self._workspace = workspace_settings

    def get(self) -> dict:
        try:
            saved = json.loads(self._file.read_text(encoding="utf-8"))
        except (OSError, ValueError):  # not set for everyone yet: what this workspace chose before 1.7.0
            own = self._workspace.get()
            return {name: own.get(name) or "" for name in ("search_provider", "search_url", "search_api_key")}
        return {"search_provider": saved["provider"], "search_url": saved["url"], "search_api_key": _decrypt(saved["api_key_enc"])}

    def save(self, provider: str, url: str, api_key: str) -> None:
        if provider not in PROVIDERS:
            raise ValueError("The web search must be duckduckgo, searxng, tavily or brave")
        before = self.get()
        if not api_key and before["search_provider"] == provider:  # another provider never gets this one's key
            api_key = before["search_api_key"]
        if provider in ("tavily", "brave") and not api_key:
            raise ValueError("Enter the API key")
        if provider == "searxng" and not url.startswith(("http://", "https://")):
            raise ValueError("Enter the SearXNG address (http:// or https://)")
        data = {"provider": provider, "url": url, "api_key_enc": encrypt_secret(api_key, _CONTEXT) if api_key else ""}
        self._file.write_text(json.dumps(data), encoding="utf-8")
        try:
            self._file.chmod(0o600)
        except OSError:
            pass


def _decrypt(value: str) -> str:
    try:
        return decrypt_secret(value, _CONTEXT) if value else ""
    except Exception:
        return ""  # another SECRET_KEY: behave as "no key"
