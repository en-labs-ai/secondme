"""Editor tools: they run inside the person's VS Code, not on the server.

The assistant calls e.g. edit_file -> EditorBridge.call() sends an "editor_tool" event on the live
stream -> the extension does it (shows the diff, asks the person if needed) -> it posts the result
to /code/tool-results/{id} -> EditorBridge.answer() wakes the waiting tool up.
So the files never leave the person's computer, also when SecondMe runs on a shared server.
"""

from __future__ import annotations

import asyncio
import base64
import json
from typing import Any, Literal
from uuid import uuid4

from pydantic import BaseModel, Field, ValidationError

from corewishlib.ai import ToolError, tool
from corewishlib.exceptions import NotFoundException

from secondme.application.common import progress
from secondme.application.common.interfaces import IImageGenerator
from secondme.application.common.model_options import image_type
from secondme.application.common.scope import current_scope

# Tools that change the project: taken away in plan mode.
CHANGING_TOOLS = {"edit_file", "multi_edit", "write_file", "delete_file", "rename_file", "run_command", "stop_command",
                  "create_image"}


class Edit(BaseModel):
    old_text: str = Field(description="Exact text to replace, copied from read_file without the line numbers.")
    new_text: str = Field(description="Replacement text.")
    replace_all: bool = Field(default=False, description="Replace every occurrence instead of exactly one.")


class Todo(BaseModel):
    content: str = Field(description="The step, short and concrete, e.g. \"Add the login test\".")
    status: Literal["pending", "in_progress", "completed"] = "pending"


class Option(BaseModel):
    label: str = Field(description="The choice, a few words.")
    description: str = Field(default="", description="What it means or costs, one sentence.")


def items_of(kind: type[BaseModel], value: Any) -> list[dict]:
    """A list argument as plain dicts. Models sometimes send a list as JSON text, or only the texts of its items."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            raise ToolError("Send a list, not text") from None
    if not isinstance(value, list) or not value:
        raise ToolError("Send a list with at least one item")
    first = next(iter(kind.model_fields))
    try:
        return [kind.model_validate({first: item} if isinstance(item, str) else item).model_dump() for item in value]
    except ValidationError as exc:
        problem = exc.errors()[0]
        raise ToolError(f"Wrong item: {'.'.join(map(str, problem['loc']))}: {problem['msg']}") from None


def _owner() -> str:
    scope = current_scope()
    return f"{scope.workspace_id}:{scope.user_id}"


class EditorBridge:
    def __init__(self, timeout: int = 900):
        self._timeout = timeout  # long enough for the person to read a diff and click
        self._pending: dict[str, tuple[str, asyncio.Future]] = {}

    async def call(self, name: str, arguments: dict) -> str:
        """Ask the editor to run a tool and wait for its answer."""
        if not progress.has_sink():
            raise ToolError("No editor is connected")
        call_id = uuid4().hex
        future = asyncio.get_running_loop().create_future()
        self._pending[call_id] = (_owner(), future)
        progress.emit("editor_tool", name, id=call_id, tool=name, arguments=arguments)
        try:
            ok, result = await asyncio.wait_for(future, self._timeout)
        except TimeoutError:
            raise ToolError("The editor did not answer (closed or timed out)") from None
        finally:
            self._pending.pop(call_id, None)
        if not ok:
            raise ToolError(result or f"{name} failed")
        return result

    def answer(self, call_id: str, result: str, is_error: bool = False) -> None:
        """The editor's answer; only the person who started the chat can answer its tools."""
        entry = self._pending.get(call_id)
        if entry is None or entry[0] != _owner() or entry[1].done():
            raise NotFoundException("No tool call is waiting with this id")
        entry[1].set_result((not is_error, result))


def editor_tools(bridge: EditorBridge) -> list:
    """The tools the extension implements (names and arguments must match extension.js)."""

    @tool
    async def list_files(pattern: str = "**/*") -> str:
        """List the project's files (without .git and what .gitignore leaves out).

        Args:
            pattern: Glob relative to the project root, e.g. "src/**/*.py". "*.py" finds them in every folder.
        """
        return await bridge.call("list_files", {"pattern": pattern})

    @tool
    async def read_file(path: str, start_line: int = 1, end_line: int = 400) -> str:
        """Read a file of the project, with line numbers (unsaved editor changes included).

        Args:
            path: Path relative to the project root.
            start_line: First line (1-based).
            end_line: Last line.
        """
        return await bridge.call("read_file", {"path": path, "start_line": start_line, "end_line": end_line})

    @tool
    async def search(text: str, pattern: str = "**/*", regex: bool = False, context_lines: int = 0,
                     include_ignored: bool = False) -> str:
        """Find lines across the project (case-insensitive, fast also in big projects).

        Args:
            text: Text to search for, or a regular expression when regex is true.
            pattern: Glob of the files to search, e.g. "**/*.ts".
            regex: text is a regular expression, e.g. "def (get|set)_user" or "TODO|FIXME".
            context_lines: Also show this many lines around each hit (max 10).
            include_ignored: Also search files that .gitignore leaves out (node_modules, build output).
        """
        return await bridge.call("search", {"text": text, "pattern": pattern, "regex": regex,
                                            "context_lines": max(0, min(context_lines, 10)),
                                            "include_ignored": include_ignored})

    @tool
    async def edit_file(path: str, old_text: str, new_text: str, replace_all: bool = False) -> str:
        """Replace one exact occurrence of old_text with new_text. The user sees the diff and may reject it.

        Args:
            path: Path relative to the project root.
            old_text: Exact text to replace, without the line numbers (must occur exactly once, unless replace_all;
                read the file first).
            new_text: Replacement text.
            replace_all: Replace every occurrence, e.g. to rename a variable.
        """
        return await bridge.call("edit_file", {"path": path, "old_text": old_text, "new_text": new_text,
                                               "replace_all": replace_all})

    @tool
    async def multi_edit(path: str, edits: list[Edit]) -> str:
        """Make several changes to one file at once: use it instead of several edit_file calls on the same file.
        The edits are applied in order; if one doesn't fit, none is made. The user sees one diff.

        Args:
            path: Path relative to the project root.
            edits: The changes, in order; each sees the text the ones before it made.
        """
        return await bridge.call("multi_edit", {"path": path, "edits": items_of(Edit, edits)})

    @tool
    async def write_file(path: str, content: str) -> str:
        """Create a file, or overwrite one with its full content. The user sees the diff and may reject it.

        Args:
            path: Path relative to the project root (folders are created).
            content: Complete file content, no placeholders.
        """
        return await bridge.call("write_file", {"path": path, "content": content})

    @tool
    async def delete_file(path: str) -> str:
        """Delete a file or folder of the project (it goes to the recycle bin). The user approves it first.

        Args:
            path: Path relative to the project root.
        """
        return await bridge.call("delete_file", {"path": path})

    @tool
    async def rename_file(path: str, new_path: str) -> str:
        """Rename or move a file or folder inside the project (open editors follow it). The user approves it first.

        Args:
            path: Current path relative to the project root.
            new_path: New path relative to the project root (folders are created).
        """
        return await bridge.call("rename_file", {"path": path, "new_path": new_path})

    @tool
    async def run_command(command: str, background: bool = False) -> str:
        """Run a shell command in the project root (tests, builds, git, docker) and return its output.
        The user approves it first. Long jobs (docker build / push, big builds, servers): background=true returns
        a job id at once; check it with command_output and keep working meanwhile.

        Args:
            command: The command line, e.g. "pytest -q" or "docker build -t app ."
            background: Run it in the background and return a job id instead of waiting.
        """
        return await bridge.call("run_command", {"command": command, "background": background})

    @tool
    async def command_output(job_id: str, wait_seconds: int = 0) -> str:
        """The output so far of a background command, and whether it finished (with its exit code).

        Args:
            job_id: The id run_command returned.
            wait_seconds: Wait up to this many seconds (max 120) for it to finish before answering.
        """
        return await bridge.call("command_output", {"job_id": job_id, "wait_seconds": max(0, min(wait_seconds, 120))})

    @tool
    async def stop_command(job_id: str) -> str:
        """Stop a background command.

        Args:
            job_id: The id run_command returned.
        """
        return await bridge.call("stop_command", {"job_id": job_id})

    @tool
    async def get_diagnostics(path: str = "") -> str:
        """The editor's errors and warnings (compiler, linter).

        Args:
            path: One file relative to the project root; empty = the whole project.
        """
        return await bridge.call("get_diagnostics", {"path": path})

    return [list_files, read_file, search, edit_file, multi_edit, write_file, delete_file, rename_file, run_command, command_output,
            stop_command, get_diagnostics]


def talking_tools(bridge: EditorBridge) -> list:
    """What the agent uses to keep the person informed: its to-do list, and a question with choices."""

    @tool
    async def update_todos(todos: list[Todo]) -> str:
        """Show the user your to-do list for this task, or update it. Use it for work with three or more steps:
        write the list first, then call it again whenever a step starts or is done. Not for small jobs.

        Args:
            todos: The whole list, every time. Exactly one step is in_progress while you work.
        """
        progress.emit("todos", todos=items_of(Todo, todos))
        return "The user sees the list. Go on with the step that is in progress."

    @tool
    async def ask_user(question: str, options: list[Option], multiple: bool = False) -> str:
        """Ask the user to choose, when the work depends on a decision that only they can make: unclear
        requirements, or several good ways with different results. Not for things you can find out yourself, and
        not to ask for permission (changes and commands already ask).

        Args:
            question: One clear question.
            options: 2 to 4 choices, the one you recommend first. The user can also write their own answer.
            multiple: The user may pick several.
        """
        return await bridge.call("ask_user", {"question": question, "options": items_of(Option, options)[:6],
                                              "multiple": multiple})

    return [update_todos, ask_user]


def image_tool(bridge: EditorBridge, images: IImageGenerator | None):
    """create_image: the server's image model draws the picture, the editor shows it and saves it in the project."""

    @tool
    async def create_image(prompt: str, path: str, size: str = "1024x1024") -> str:
        """Create a new picture (logo, icon, illustration, placeholder or background image) and save it in the
        project. The user sees it in the chat and may reject it.

        Args:
            prompt: A detailed description: subject, style, colours, composition, text to show (if any).
            path: Where to save it, relative to the project root, e.g. "assets/logo.png" (the extension of the
                picture's real type is used).
            size: "1024x1024" (square), "1536x1024" (landscape) or "1024x1536" (portrait).
        """
        if images is None or not images.available():
            raise ToolError("No image model is set: the user can choose one in SecondMe > Settings > Image model")
        progress.emit("tool_start", path, tool="create_image")  # drawing takes a while: show it
        try:
            data = await images.generate(prompt, size)
        except RuntimeError as exc:
            progress.emit("tool_done", str(exc), tool="create_image", ok=False)
            raise ToolError(str(exc)) from exc
        progress.emit("tool_done", "", tool="create_image", ok=True)
        media_type, extension = image_type(data)
        stem = path.rsplit(".", 1)[0] if "." in path.rsplit("/", 1)[-1] else path
        return await bridge.call("save_image", {"path": stem + extension, "media_type": media_type, "prompt": prompt,
                                                "data": base64.b64encode(data).decode()})

    return create_image
