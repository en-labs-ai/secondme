"""CodeAssistant - the agent behind the VS Code extension: it reads, edits and tests the person's project
through the editor tools, and uses SecondMe's memory and knowledge for their conventions.

Modes (picked in the extension): ask / acceptEdits / auto only change what the extension asks the
person before doing; plan takes the changing tools away so the agent explores and proposes a plan.
Long conversations are compacted: the older part is replaced by a summary written by the model.
Every chat is saved (session history), so it can be opened and continued later, also after a restart.
Work that is stopped or fails halfway is kept too: the files were already changed, so the next message must know.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime
from uuid import uuid4

from corewishlib.ai import Agent, Message
from corewishlib.ai.agent import MAX_ITERATIONS
from corewishlib.exceptions import ConflictException, NotFoundException

from secondme.application.activity.log import ActivityLog
from secondme.application.brain.runtime import BrainRuntime
from secondme.application.brain.subagents import subagent_tool
from secondme.application.code.editor import (
    CHANGING_TOOLS,
    Edit,
    EditorBridge,
    Todo,
    editor_tools,
    image_tool,
    items_of,
    talking_tools,
)
from secondme.application.common import model_options, progress
from secondme.application.common.interfaces import ICodeChatStore, IImageGenerator, IModelProvider
from secondme.application.common.llm_wire import message_from_wire, message_to_wire
from secondme.application.common.scope import current_scope
from secondme.application.common.text import truncate
from secondme.application.memory.service import MemoryService, project_name
from secondme.application.memory.use_cases import render_context

# SecondMe tools the coding agent may use besides the editor tools.
BRAIN_TOOLS = ["search_knowledge", "recall", "remember", "web_search", "read_url"]
# What the coding chat's parallel sub-agents may use: looking only.
SUBAGENT_TOOLS = ["search_knowledge", "recall", "web_search", "read_url"]
DEFAULT_EFFORT = "high"  # nothing picked: think first; local models left to themselves (Qwen) answer much worse
IMAGE_TOKENS = 1500  # a picture costs about this many tokens of context
SUMMARY_START = "(Summary of our conversation so far)"
JOINED_START = "(The user sent this while you were working - take it into account now)"
STEP_LIMIT_START = "(Step limit reached)"
STEP_LIMIT_PROMPT = STEP_LIMIT_START + """ You used all the steps for this message. Don't call tools now: tell the user
what you found and changed so far and what is left to do. They can say "continue" and you go on from there."""
CUT_OFF_RESULT = "(No result: the work was stopped or failed here. It may be half done, so check before you rely on it.)"
CUT_OFF_ANSWER = "(The work was cut off here, before it was finished.)"
KEEP_RESULTS = 8  # the newest messages whose tool results stay complete when a long task is shortened
SHORT_RESULT = 300  # characters kept of an older tool result
SHORTENED = "\n… (older output shortened to save context: run the tool again if you need it)"
STOPPED_ANSWER = 'I stopped before finishing (step limit). Say "continue" and I\'ll go on from where I stopped.'

logger = logging.getLogger(__name__)

CODE_PROMPT = """You are SecondMe Code, a coding assistant working inside the user's VS Code on the project "{project}".

How to work:
- Read a short message together with the conversation before it, and expect typing mistakes. Praise, thanks or a
  confirmation ("well done, correct") is no task: answer in one short sentence, without tools.
- Look before you change: list_files, search and read_file. Never guess what a file contains.
- "@path" in a message names a file of the project: read it first.
- search takes plain text or a regular expression (regex=true). To look at several files or search for several things,
  call the tools together in one step.
- Before you use tools, say in one short sentence what you are going to do; the user reads along.
- Work with three or more steps: write a to-do list with update_todos first and keep it up to date.
- ask_user when a decision only the user can make changes what you do; otherwise choose a sensible way and say so.
- Change code with edit_file (old_text copied exactly from read_file, without line numbers), multi_edit for several
  places in one file, or write_file for new files; delete_file / rename_file to remove or move files.
  The user may approve every change and can reject it: then ask what they want instead, don't repeat it.
- Big or broad tasks: run_subagents explores several parts of the code or researches several topics on the web in
  parallel (they only look); then you decide and make the changes yourself.
- After changing code, check it: get_diagnostics, and run_command for the tests or build when the project has them.
  Fix what fails.
- Long jobs (docker build / push, big builds, deploys): run_command with background=true, keep working, and check
  command_output (wait_seconds to wait for it) before you report the result.
- Pictures the project needs (logo, icon, illustration, placeholder image): create_image saves one in the project.
- Keep changes small and in the project's existing style. Don't touch unrelated code.
- Questions about the code: answer from the files you read and name them (path:line).
- Questions about libraries, APIs or errors you don't know, or when the user wants current / latest practices:
  web_search and read_url (official docs, release notes), don't guess from memory.
- Use recall / search_knowledge for the user's conventions and saved libraries. Call remember (project="{project}")
  when the user states a convention or a decision is made.
- Finish with a short summary: the files you changed and anything left to do.
Be concise."""

PLAN_RULES = """PLAN MODE: the user wants a plan before anything changes. You can only look: list_files, search,
read_file, get_diagnostics, web_search, run_subagents, and ask_user when the plan depends on their choice.
Explore what the task needs, then reply with a concrete step-by-step plan: which files change and how, new files, and
how to verify it (tests / commands). End by asking whether to go ahead."""

COMPACT_PROMPT = """Summarize this coding session so the work can continue without it. Include: the user's goals and
requests, decisions and conventions, the to-do list with the state of each step, the files read or changed and what
changed in them, commands run and their results, open problems and next steps. Keep exact file paths, names and error
messages. Be complete but concise.

SESSION:
"""


class CodeAssistant:
    def __init__(self, runtime: BrainRuntime, models: IModelProvider, memory: MemoryService,
                 activity: ActivityLog, bridge: EditorBridge, compact_at: int = 60000,
                 chats: ICodeChatStore | None = None, max_steps: int = 150, images: IImageGenerator | None = None):
        self._runtime = runtime
        self._models = models
        self._memory = memory
        self._activity = activity
        self._bridge = bridge
        self._compact_at = compact_at  # estimated tokens of history that trigger a compaction
        self._images = images  # create_image: pictures for the project (logos, icons...)
        self._max_steps = max_steps  # tool steps for one message; then it reports where it is
        self._chats = chats  # saved chats (session history); None: kept in memory only
        self._conversations: dict[str, list[Message]] = {}  # the open chats; the rest is loaded from _chats
        self._inbox: dict[str, list[str]] = {}  # running chats -> messages the user sent meanwhile

    async def chat(self, message: str, conversation_id: str | None = None, project: str = "", context: str = "",
                   mode: str = "ask", effort: str = "", images: list[dict] | None = None, rules: str = "",
                   model: str = "") -> dict:
        """model: the id of a configured model; "" (or one that is gone) = the default model."""
        with model_options.using_model(model if model and self._models.provider_config(model) else ""):
            return await self._chat(message, conversation_id, project, context, mode, effort, images, rules)

    async def _chat(self, message: str, conversation_id: str | None, project: str, context: str,
                    mode: str, effort: str, images: list[dict] | None, rules: str) -> dict:
        conversation_id = conversation_id or str(uuid4())
        key = _key(conversation_id)
        history = self._history(key, conversation_id)
        if history and estimate_tokens(history) > self._compact_at:
            history = await self._compacted(history)
        project = project_name(project)

        parts = [CODE_PROMPT.format(project=project or "the open folder"),
                 f"Now: {datetime.now().strftime('%Y-%m-%d %H:%M')}."]
        if project:  # its memories; every time, because the system prompt isn't part of the saved conversation
            briefing = render_context(await self._memory.project_context(project, message), max_chars=3000)
            parts.append(f"What SecondMe knows about this project and the user:\n{briefing}")
        if rules:
            parts.append(f"The project's rules for assistants. Follow them, unless the user asks for something else:\n{rules}")
        if context:
            parts.append(f"The editor right now (open file, selection, errors):\n{context}")
        tools = editor_tools(self._bridge) + talking_tools(self._bridge) + self._runtime.build_tools(BRAIN_TOOLS, orchestration=False)
        tools.append(subagent_tool(self._models, self._subagent_tools))
        if self._images is not None and self._images.available():
            tools.append(image_tool(self._bridge, self._images))
        if mode == "plan":
            parts.append(PLAN_RULES)
            tools = [t for t in tools if t.name not in CHANGING_TOOLS and t.name != "remember"]

        model = _WithInbox(self._model(), lambda: self._take(key), self._fit, message)
        agent = Agent(model=model, tools=tools, system_prompt="\n\n".join(parts),
                      max_iterations=max(self._models.max_iterations, self._max_steps), name="code")
        user = model_options.attach_images(Message.user(message), images or [])
        progress.emit("thinking", "Working on it")
        self._inbox[key] = []
        executions = []
        try:
            with progress.streaming(True), model_options.reasoning(effort or DEFAULT_EFFORT):
                result = await agent.run(messages=history + [user])
                executions += result.tool_executions
                while self._inbox.get(key):  # sent just as the work finished: carry on with it
                    result = await agent.run(messages=result.messages)  # the inbox model adds the messages
                    executions += result.tool_executions
                if result.stop_reason == MAX_ITERATIONS:  # out of steps mid-task: say where it is, not nothing
                    await self._report_progress(agent, result)
        except BaseException:  # the person pressed Stop (cancelled), or the model failed
            self._conversations[key] = _closed(model.messages or history + [user])
            self._save(conversation_id, project, self._conversations[key])
            raise
        finally:
            self._inbox.pop(key, None)

        self._conversations[key] = _closed(result.messages)  # an answer cut at the token limit can end in a tool call
        self._save(conversation_id, project, self._conversations[key])
        tools_used = [e.name for e in executions]
        await self._activity.record("code_chat", message, project=project, mode=mode, tools=tools_used,
                                    answer=truncate(result.output, 1000))
        return {
            "conversation_id": conversation_id,
            "answer": result.output or STOPPED_ANSWER,
            "tools_used": tools_used,
            "completed": result.completed,
            "mode": mode,
            "context_tokens": estimate_tokens(result.messages),
        }

    async def _report_progress(self, agent: Agent, result) -> None:
        """One more model call, asked for a progress report instead of more tools. Its tool calls (if any) are
        dropped, so the conversation stays valid and "continue" picks up from here."""
        result.messages.append(Message.user(STEP_LIMIT_PROMPT))
        try:
            response = await self._model().complete(result.messages, agent.tools.list(), agent.system_prompt)
            text = (response.message.content or "").strip()
        except Exception:
            logger.exception("Progress report failed")
            text = ""
        result.output = text or STOPPED_ANSWER
        result.messages.append(Message.assistant(result.output))

    def add_message(self, conversation_id: str, message: str) -> dict:
        """A message the user sent while the chat is working: it joins the work at the next step."""
        key = _key(conversation_id)
        if key not in self._inbox:
            raise ConflictException("SecondMe isn't working on this chat right now: send it as a new message")
        self._inbox[key].append(message)
        return {"conversation_id": conversation_id, "queued": len(self._inbox[key])}

    def models(self) -> list[dict]:
        """The models a chat can use: [{id, name, model, default}]."""
        return [{k: p[k] for k in ("id", "name", "model", "default")} for p in self._models.describe()["providers"] if p["online"]]

    def _model(self):
        return self._models.get_model(model_options.provider())

    def _take(self, key: str) -> list[str]:
        waiting, self._inbox[key] = self._inbox.get(key, []), []
        return waiting

    def _subagent_tools(self) -> list:
        """A sub-agent's tools: the editor's look-only tools and the web."""
        looking = [t for t in editor_tools(self._bridge) if t.name not in CHANGING_TOOLS]
        return looking + self._runtime.build_tools(SUBAGENT_TOOLS, orchestration=False)

    async def compact(self, conversation_id: str) -> dict:
        """Replace the conversation so far with a summary (the extension's /compact)."""
        key = _key(conversation_id)
        history = self._history(key, conversation_id)
        if not history:
            raise NotFoundException("No such conversation")
        self._conversations[key] = await self._compacted(history)
        self._save(conversation_id, "", self._conversations[key])
        return {"conversation_id": conversation_id, "context_tokens": estimate_tokens(self._conversations[key])}

    # ---- session history ----

    def list_chats(self) -> list[dict]:
        """The saved chats, newest first: [{id, title, project, updated_at}]."""
        return self._chats.list() if self._chats else []

    def open_chat(self, conversation_id: str) -> dict:
        """A saved chat as the extension shows it (messages, diffs, commands, steps); it can then be continued."""
        chat = self._chats.get(conversation_id) if self._chats else None
        if not chat:
            raise NotFoundException("No such conversation")
        messages = [message_from_wire(m) for m in chat.get("messages", [])]
        return {"id": conversation_id, "title": chat.get("title", ""), "project": chat.get("project", ""),
                "items": history_items(messages), "context_tokens": estimate_tokens(messages)}

    def delete_chat(self, conversation_id: str) -> dict:
        key = _key(conversation_id)
        if key in self._inbox:
            raise ConflictException("SecondMe is working on this chat: stop it first")
        self._conversations.pop(key, None)
        if not (self._chats and self._chats.delete(conversation_id)):
            raise NotFoundException("No such conversation")
        return {"id": conversation_id}

    def _history(self, key: str, conversation_id: str) -> list[Message]:
        if key not in self._conversations and self._chats:  # an older chat opened from the history
            chat = self._chats.get(conversation_id)
            if chat:
                self._conversations[key] = [message_from_wire(m) for m in chat.get("messages", [])]
        return self._conversations.get(key, [])

    def _save(self, conversation_id: str, project: str, messages: list[Message]) -> None:
        if not self._chats:
            return
        try:
            old = self._chats.get(conversation_id) or {}
            now = datetime.now(UTC).isoformat(timespec="seconds")
            self._chats.save({
                "id": conversation_id, "title": old.get("title") or chat_title(messages),
                "project": project or old.get("project", ""), "created_at": old.get("created_at", now),
                "updated_at": now, "messages": [_stored(m) for m in messages],
            })
        except Exception:  # the answer matters more than its copy in the history
            logger.exception("Could not save code chat %s", conversation_id)

    async def _fit(self, messages: list[Message], request: str) -> bool:
        """Keep a running task inside the model's context: shorten old tool results and, if that isn't enough,
        replace everything before the current step with a summary. Changes *messages*, the agent's own list.
        False: the summary failed, don't try again in this task."""
        if estimate_tokens(messages) <= self._compact_at:
            return True
        # The current step (the last answer, its tool results, what the user added) stays: the model hasn't seen it yet.
        step = len(messages) - 1
        while step > 0 and (messages[step].tool_call_id or messages[step].content.startswith(JOINED_START)):
            step -= 1
        old = min(step, max(0, len(messages) - KEEP_RESULTS))
        messages[:old] = [_shortened(m) for m in messages[:old]]
        if estimate_tokens(messages) <= self._compact_at or estimate_tokens(messages[:step]) <= self._compact_at // 4:
            return True  # it fits, or the current step itself is what is big: a summary wouldn't help
        summary = await self._summary(messages[:step])
        if not summary:
            return False
        start = f"{SUMMARY_START}\n{summary}"
        if messages[step].role == "user":
            messages[:step] = [Message.user(start), Message.assistant("Understood. I'll continue from there.")]
        else:
            messages[:step] = [Message.user(f"{start}\n\nThe user's request you are working on:\n{request}")]
        return True

    async def _compacted(self, history: list[Message]) -> list[Message]:
        summary = await self._summary(history)
        if not summary:  # the model failed: keep the latest turns instead
            starts = [i for i, m in enumerate(history) if m.role == "user"]
            return history[starts[-1]:] if starts else history
        return [Message.user(f"{SUMMARY_START}\n{summary}"),
                Message.assistant("Understood. I'll continue from there.")]

    async def _summary(self, history: list[Message]) -> str:
        """The conversation so far, summarized by the model; "" when that failed."""
        progress.emit("compact", "Compacting the conversation to save context")
        try:
            with progress.streaming(False):  # the summary is not part of the answer
                response = await self._model().complete(
                    [Message.user(COMPACT_PROMPT + transcript(history))], system="You summarize coding sessions.")
            return (response.message.content or "").strip()
        except Exception:
            logger.exception("Could not summarize the conversation")
            return ""


class _WithInbox:
    """The chat model, plus: before each model call, messages the user sent meanwhile join the conversation
    (like typing to Claude Code while it works), and a conversation that got too long is shortened."""

    def __init__(self, model, take, fit, request: str):
        self._model = model
        self._take = take
        self._fit = fit
        self._request = request  # what the user wants, also when the conversation is replaced with a summary
        self.messages: list[Message] = []  # the agent's own history: what was done so far, if the work is cut off

    async def complete(self, messages, tools=(), system=None):
        if isinstance(messages, list):  # the agent's own history: what is changed here stays in the conversation
            self.messages = messages
            for text in self._take():
                messages.append(Message.user(f"{JOINED_START}\n{text}"))
                self._request += f"\n{text}"
                progress.emit("user_added", truncate(text, 200))
            if self._fit and not await self._fit(messages, self._request):
                self._fit = None
        return await self._model.complete(messages, tools, system)


def _key(conversation_id: str) -> str:
    scope = current_scope()
    return f"{scope.workspace_id}:{scope.user_id}:{conversation_id}"  # never share a chat across users


def estimate_tokens(messages: list[Message]) -> int:
    """Rough size of a conversation in tokens (about 4 characters per token)."""
    chars = 0
    for m in messages:
        chars += len(m.content or "") + sum(len(json.dumps(c.arguments)) for c in m.tool_calls)
        chars += 4 * IMAGE_TOKENS * len(model_options.images_of(m))
    return chars // 4


def _shortened(message: Message) -> Message:
    """A tool result cut to its start (the first line says what happened, e.g. "exit 0"); others stay as they are."""
    if not message.tool_call_id or len(message.content or "") <= SHORT_RESULT + len(SHORTENED):
        return message
    return Message.tool(message.tool_call_id, message.content[:SHORT_RESULT] + SHORTENED, message.is_error)


def _closed(messages: list[Message]) -> list[Message]:
    """A cut-off conversation that can go on: models refuse one with a tool call that has no result."""
    answered = {m.tool_call_id for m in messages if m.tool_call_id}
    closed = list(messages) + [Message.tool(call.id, CUT_OFF_RESULT, is_error=True)
                               for m in messages for call in m.tool_calls if call.id not in answered]
    if closed[-1].role != "assistant":  # some models want user and assistant to take turns
        closed.append(Message.assistant(CUT_OFF_ANSWER))
    return closed


def transcript(messages: list[Message], limit: int = 200000) -> str:
    """The conversation as text for the summary (tool results shortened; the newest part if it is very long)."""
    lines = []
    for m in messages:
        if m.role == "user":
            images = len(model_options.images_of(m))
            lines.append(f"USER: {m.content}" + (f" [{images} image(s) attached]" if images else ""))
        elif m.role == "assistant":
            calls = "; ".join(f"{c.name}({truncate(json.dumps(c.arguments, ensure_ascii=False), 300)})"
                              for c in m.tool_calls)
            lines.append(f"ASSISTANT: {m.content}" + (f"\n  [called {calls}]" if calls else ""))
        else:
            lines.append(f"{'TOOL ERROR' if m.is_error else 'TOOL RESULT'}: {truncate(m.content, 1500)}")
    text = "\n".join(lines)
    return text[-limit:]


def _stored(message: Message) -> dict:
    """A message as saved: pictures are left out (too big), only how many there were is kept."""
    wire = message_to_wire(message)
    images = wire["provider_data"].pop("images", None) if isinstance(wire["provider_data"], dict) else None
    if images:
        wire["provider_data"]["image_count"] = len(images)
    return wire


def chat_title(messages: list[Message]) -> str:
    """The first thing the user asked, on one line."""
    for m in messages:
        if m.role == "user" and m.content and not m.content.startswith(SUMMARY_START):
            text = " ".join(m.content.removeprefix(JOINED_START).split())
            return text[:77] + "..." if len(text) > 80 else text
    return "Chat"


def history_items(messages: list[Message]) -> list[dict]:
    """A saved conversation as the extension's chat items: user messages, answers, diffs, commands and steps."""
    results = {m.tool_call_id: m for m in messages if m.tool_call_id}
    items = []
    for m in messages:
        if m.role == "user" and not m.tool_call_id:
            if m.content.startswith(STEP_LIMIT_START):
                continue
            if m.content.startswith(SUMMARY_START):
                items.append({"type": "notice", "text": "The earlier part of this chat was compacted into a summary."})
                continue
            text = m.content.removeprefix(JOINED_START).strip()
            count = len(model_options.images_of(m)) or (m.provider_data or {}).get("image_count", 0)
            items.append({"type": "user", "text": text + (f"\n[{count} image(s)]" if count else "")})
        elif m.role == "assistant":
            if m.tool_calls and m.content.strip():  # what it said before it used the tools
                items.append({"type": "text", "text": m.content})
            for call in m.tool_calls:
                items.append(_tool_item(call.name, call.arguments or {}, results.get(call.id)))
            if not m.tool_calls and m.content and not (items and items[-1]["type"] == "notice"):
                items.append({"type": "answer", "text": m.content})
    return items


def _tool_item(name: str, args: dict, result: Message | None) -> dict:
    failed = result is None or result.is_error
    output = result.content if result else ""
    if name == "edit_file" and not failed:
        old, new = str(args.get("old_text", "")).splitlines(), str(args.get("new_text", "")).splitlines()
        lines = [["-", line] for line in old] + [["+", line] for line in new]
        return {"type": "diff", "path": args.get("path", ""), "isNew": False,
                "stat": f"+{len(new)} −{len(old)} lines", "lines": _cap(lines)}
    if name == "multi_edit" and not failed:
        edits = [(e["old_text"].splitlines(), e["new_text"].splitlines()) for e in items_of(Edit, args.get("edits"))]
        lines = [line for old, new in edits for line in [["-", x] for x in old] + [["+", x] for x in new]]
        return {"type": "diff", "path": args.get("path", ""), "isNew": False, "lines": _cap(lines),
                "stat": f"+{sum(len(new) for _, new in edits)} −{sum(len(old) for old, _ in edits)} lines"}
    if name == "update_todos" and not failed:
        return {"type": "todos", "todos": items_of(Todo, args.get("todos"))}
    if name == "ask_user" and not failed:
        return {"type": "answered", "question": args.get("question", ""), "answer": truncate(output, 1000)}
    if name == "write_file" and not failed:
        new = str(args.get("content", "")).splitlines()
        return {"type": "diff", "path": args.get("path", ""), "isNew": True, "kind": "Wrote",
                "stat": f"+{len(new)} lines", "lines": _cap([["+", line] for line in new])}
    if name == "run_command" and not failed and output.startswith("exit "):
        code, _, text = output.partition("\n")
        code = code.removeprefix("exit ")
        return {"type": "command", "command": args.get("command", ""), "output": truncate(text, 4000),
                "code": int(code) if code.isdigit() else code}
    return {"type": "step", "tool": name, "arguments": args, "state": "error" if failed else "ok",
            "detail": truncate(output, 500) if failed else ""}


def _cap(lines: list) -> list:
    return lines[:300] + [[" ", f"… {len(lines) - 300} more lines"]] if len(lines) > 300 else lines
