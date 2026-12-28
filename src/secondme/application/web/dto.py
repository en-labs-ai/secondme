"""Request DTOs for the web feature."""

from typing import Any

from pydantic import BaseModel, Field


class WebResultDTO(BaseModel):
    result: Any = None
    error: str = Field(default="", max_length=2000)


class SearchSettingsDTO(BaseModel):
    provider: str = Field(default="", max_length=20)  # duckduckgo | searxng | tavily | brave | "" (default)
    url: str = Field(default="", max_length=500)  # SearXNG base URL
    api_key: str = Field(default="", max_length=500)  # Tavily / Brave; empty = keep the saved one
