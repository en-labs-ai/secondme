"""What the desktop app's window does on this computer for a shared server's page.

The page comes from the server, which can't reach this computer's Claude Code or VS Code. So the window offers
the page this one function (see desktop.py): it changes the settings here and sends skills and memories there.
"""

from __future__ import annotations

from pathlib import Path

from secondme.client import ApiClient, import_claude_memories, import_claude_skills
from secondme.infrastructure.services.integrations import IntegrationService


def run(home: Path, action: str, value=None, workspace: str = "", api: ApiClient | None = None,
        service: IntegrationService | None = None) -> dict:
    """action: status | claude-code | vscode | hooks (value: on or off) | import-skills | import-memories | export-skill (value: its id)"""
    service = service or IntegrationService(home)
    if action == "claude-code":
        if value:
            service.connect_claude_code()
        else:
            service.disconnect_claude_code()
    elif action == "vscode":
        service.connect_vscode(bool(value))
    elif action == "hooks":
        service.set_hooks(bool(value))
    elif action in ("import-skills", "import-memories", "export-skill"):
        api = (api or ApiClient()).for_workspace(workspace)
        if action == "import-skills":
            return import_claude_skills(api, service)
        if action == "import-memories":
            return import_claude_memories(api, service.claude_home)
        skill = next((s for s in api.get("/skills")["items"] if s["id"] == value), None)
        if skill is None:
            raise ValueError("Skill not found")
        return {"path": service.write_claude_skill(skill["name"], skill["description"], skill["instructions"])}
    elif action != "status":
        raise ValueError(f"Unknown action: {action}")
    return service.status()
