"""The VS Code extension's backend: the agent runs on the server, its file / terminal tools run in the editor."""

import asyncio
import json

import pytest

from corewishlib.ai import ChatResponse, Message, ScriptedChatModel, ToolCall, Usage
from corewishlib.exceptions import NotFoundException

from conftest import API
from secondme.application.code.assistant import CodeAssistant
from secondme.application.code.editor import EditorBridge
from secondme.application.common import model_options, progress
from secondme.application.common.scope import Scope, use_scope
from secondme.infrastructure.services.model_provider import ModelProvider

OWNER = Scope(user_id="u1", workspace_id="w1", role="owner")


class FakeModels:
    max_iterations = 8

    def __init__(self, model):
        self.model = model
        self.asked = []  # the provider ids

    def get_model(self, provider_id=None):
        self.asked.append(provider_id)
        return self.model

    def provider_config(self, provider_id):
        return {"id": provider_id} if provider_id == "qwen" else None


class FakeRuntime:
    def build_tools(self, names=None, orchestration=True, connected=None):
        return []


class FakeActivity:
    async def record(self, kind, subject, **detail):
        pass


def run_with_editor(assistant, bridge, message, answers):
    """Run a chat; a fake editor answers each editor tool call from `answers` (name -> (result, is_error))."""
    calls = []

    def sink(event):
        if event["kind"] == "editor_tool":
            calls.append((event["tool"], event["arguments"]))
            result, is_error = answers[event["tool"]]
            asyncio.get_running_loop().call_soon(bridge.answer, event["id"], result, is_error)

    async def go():
        token = progress.set_sink(sink)
        try:
            return await assistant.chat(message)
        finally:
            progress.reset_sink(token)

    with use_scope(OWNER):
        return asyncio.run(go()), calls


def test_editor_runs_the_tools_and_a_rejected_edit_reaches_the_model():
    model = ScriptedChatModel([
        ToolCall(id="1", name="read_file", arguments={"path": "app.py"}),
        ToolCall(id="2", name="edit_file", arguments={"path": "app.py", "old_text": "hi", "new_text": "hello"}),
        "The user rejected the change, so app.py is unchanged.",
    ])
    bridge = EditorBridge()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), bridge)
    answers = {"read_file": ("    1  print('hi')", False), "edit_file": ("The user rejected this change", True)}

    result, calls = run_with_editor(assistant, bridge, "say hello instead", answers)

    assert [name for name, _ in calls] == ["read_file", "edit_file"]
    assert calls[1][1] == {"path": "app.py", "old_text": "hi", "new_text": "hello", "replace_all": False}
    assert "print('hi')" in model.calls[1][-1].content  # the file content came from the editor
    assert "rejected" in model.calls[2][-1].content  # the model was told the person said no
    assert result["tools_used"] == ["read_file", "edit_file"] and result["conversation_id"]


def test_only_the_chats_owner_can_answer_its_tool_calls():
    bridge = EditorBridge(timeout=5)

    async def go():
        token = progress.set_sink(lambda event: None)
        try:
            with use_scope(OWNER):
                call = asyncio.create_task(bridge.call("read_file", {"path": "a.py"}))
                await asyncio.sleep(0)
            call_id = next(iter(bridge._pending))
            with use_scope(Scope(user_id="u2", workspace_id="w1", role="owner")), pytest.raises(NotFoundException):
                bridge.answer(call_id, "stolen")
            with use_scope(OWNER):
                bridge.answer(call_id, "content")
            return await call
        finally:
            progress.reset_sink(token)

    assert asyncio.run(go()) == "content"


def test_code_chat_streams_the_answer(client, monkeypatch):
    models = client.app.state.container.models
    monkeypatch.setattr(models, "get_model", lambda provider_id=None: ScriptedChatModel(["Nothing to change."]))
    events = []
    with client.stream("POST", f"{API}/code/chat", json={"message": "check the code", "project": "C:/code/Demo",
                                                         "context": "Open file: app.py"}) as response:
        assert response.status_code == 200
        for line in response.iter_lines():
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))
    assert events[-1]["type"] == "done" and events[-1]["data"]["answer"] == "Nothing to change."


def test_unknown_tool_result_is_404(client):
    response = client.post(f"{API}/code/tool-results/nope", json={"result": "x"})
    assert response.status_code == 404


class RecordingModel:
    """Answers every call; remembers the tools, messages and system prompt it was given."""

    def __init__(self, answer="Done.", summary="SUMMARY: edited app.py"):
        self.answer, self.summary = answer, summary
        self.calls = []

    async def complete(self, messages, tools=(), system=None):
        from corewishlib.ai import Message
        from corewishlib.ai.types import END_TURN, ChatResponse, Usage

        self.calls.append({"tools": [t.name for t in tools], "messages": list(messages), "system": system or ""})
        text = self.summary if "summarize" in (system or "") else self.answer
        return ChatResponse(Message.assistant(text), END_TURN, Usage(0, 0))


def chat(assistant, **kwargs):
    async def go():
        token = progress.set_sink(lambda event: None)
        try:
            return await assistant.chat(**kwargs)
        finally:
            progress.reset_sink(token)

    with use_scope(OWNER):
        return asyncio.run(go())


def test_plan_mode_can_only_look():
    model = RecordingModel("1. Change app.py ...")
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), EditorBridge())
    result = chat(assistant, message="add logging", mode="plan")
    tools = set(model.calls[0]["tools"])
    assert {"read_file", "search", "list_files"} <= tools
    assert not tools & {"edit_file", "write_file", "run_command"}
    assert "PLAN MODE" in model.calls[0]["system"] and result["mode"] == "plan"


def test_images_go_with_the_message_and_long_chats_are_compacted():
    model = RecordingModel()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), EditorBridge(), compact_at=1000)
    image = {"media_type": "image/png", "data": "aGVsbG8="}
    first = chat(assistant, message="what is wrong in this screenshot?", images=[image])
    sent = model.calls[0]["messages"][-1]
    assert sent.provider_data["images"] == [image] and first["context_tokens"] >= 1500  # a picture counts

    second = chat(assistant, message="now fix it", conversation_id=first["conversation_id"])
    summary_call, answer_call = model.calls[1], model.calls[2]
    assert "summarize" in summary_call["system"] and "1 image(s) attached" in summary_call["messages"][0].content
    assert "SUMMARY: edited app.py" in answer_call["messages"][0].content  # the old turns were replaced
    assert second["context_tokens"] < first["context_tokens"]


def test_streaming_models_send_images_and_reasoning_effort():
    from types import SimpleNamespace as NS

    import httpx
    import openai

    from corewishlib.ai import Message

    from secondme.application.common import model_options
    from secondme.infrastructure.services.streaming_models import StreamingOpenAIChatModel

    sent = []

    async def create(**params):
        sent.append(params)
        if "reasoning_effort" in params:  # a model without reasoning levels
            raise openai.BadRequestError("unknown parameter", response=httpx.Response(400, request=httpx.Request("POST", "http://x")),
                                         body=None)

        async def chunks():
            yield NS(usage=None, choices=[NS(delta=NS(content="Hi", tool_calls=None), finish_reason="stop")])
        return chunks()

    model = StreamingOpenAIChatModel("m", client=NS(chat=NS(completions=NS(create=create))))
    message = model_options.attach_images(Message.user("look"), [{"media_type": "image/png", "data": "QUJD"}])

    async def go():
        token = progress.set_sink(lambda event: None)
        try:
            with progress.streaming(True), model_options.reasoning("max"):
                return await model.complete([message])
        finally:
            progress.reset_sink(token)

    response = asyncio.run(go())
    assert response.message.content == "Hi"
    assert sent[0]["reasoning_effort"] == "max" and "reasoning_effort" not in sent[1]  # asked again without it
    content = sent[1]["messages"][0]["content"]
    assert content[0] == {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}}
    assert content[1] == {"type": "text", "text": "look"}


def test_reasoning_level_falls_back_to_the_closest_one_the_model_has():
    from types import SimpleNamespace as NS

    import httpx
    import openai

    from corewishlib.ai import Message

    from secondme.application.common import model_options
    from secondme.infrastructure.services.streaming_models import StreamingOpenAIChatModel

    sent = []

    async def create(**params):  # like Qwen: only off / low / high / xhigh
        sent.append(params.get("reasoning_effort"))
        if params.get("reasoning_effort") not in ("xhigh", "high", "low", "off"):
            raise openai.BadRequestError("reasoning_effort must be one of ('xhigh', 'high', 'low', 'off')",
                                         response=httpx.Response(400, request=httpx.Request("POST", "http://x")), body=None)

        async def chunks():
            yield NS(usage=None, choices=[NS(delta=NS(content="ok", tool_calls=None), finish_reason="stop")])
        return chunks()

    model = StreamingOpenAIChatModel("qwen", client=NS(chat=NS(completions=NS(create=create))))

    async def ask(level):
        token = progress.set_sink(lambda event: None)
        try:
            with progress.streaming(True), model_options.reasoning(level):
                return await model.complete([Message.user("hi")])
        finally:
            progress.reset_sink(token)

    asyncio.run(ask("medium"))
    asyncio.run(ask("max"))
    assert sent == ["medium", "high", "xhigh"]  # medium -> high once; afterwards max goes straight to xhigh
    assert model_options.closest("off", ["low", "high"]) == "low"


def test_subagents_run_in_parallel_and_only_look():
    from corewishlib.ai import Message
    from corewishlib.ai.types import END_TURN, ChatResponse, Usage

    from secondme.application.brain.subagents import subagent_tool

    running, peak = [0], [0]

    class SlowModel:
        async def complete(self, messages, tools=(), system=None):
            running[0] += 1
            peak[0] = max(peak[0], running[0])
            await asyncio.sleep(0.05)
            running[0] -= 1
            return ChatResponse(Message.assistant(f"report on {messages[0].content}"), END_TURN, Usage(0, 0))

    events = []
    tool = subagent_tool(FakeModels(SlowModel()), lambda: [])
    schema = tool.to_openai()["function"]["parameters"]["properties"]["tasks"]
    assert schema["type"] == "array"

    async def go():
        token = progress.set_sink(events.append)
        try:
            return await tool.func(tasks=["find the auth code", "check the latest FastAPI release", " "])
        finally:
            progress.reset_sink(token)

    report = asyncio.run(go())
    assert peak[0] == 2  # both worked at the same time
    assert "## Sub-agent 1: find the auth code\nreport on find the auth code" in report
    assert "Sub-agent 2: check the latest FastAPI release" in report
    assert [e["kind"] for e in events].count("tool_start") == 2


def test_coding_chat_has_delete_rename_and_subagents_but_plan_mode_cannot_change():
    model = RecordingModel()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), EditorBridge())
    chat(assistant, message="clean up")
    chat(assistant, message="plan it", mode="plan")
    normal, plan = set(model.calls[0]["tools"]), set(model.calls[1]["tools"])
    assert {"delete_file", "rename_file", "run_subagents"} <= normal
    assert "run_subagents" in plan and not plan & {"delete_file", "rename_file", "edit_file"}


def test_brain_chat_can_run_subagents(client):
    runtime = client.app.state.container.runtime
    names = {t.name for t in runtime.build_tools()}
    assert "run_subagents" in names
    assert "run_subagents" not in {t.name for t in runtime.build_tools(orchestration=False)}  # skills, teams, helpers


def test_a_message_sent_while_working_joins_the_running_task():
    from corewishlib.ai import Message
    from corewishlib.ai.types import END_TURN, ChatResponse, Usage
    from corewishlib.exceptions import ConflictException

    seen = []

    class Model:
        async def complete(self, messages, tools=(), system=None):
            seen.append([m.content for m in messages])
            if len(seen) == 1:  # the user types while the first step runs
                assistant.add_message("c1", "also add a test")
            return ChatResponse(Message.assistant(f"answer {len(seen)}"), END_TURN, Usage(0, 0))

    assistant = CodeAssistant(FakeRuntime(), FakeModels(Model()), None, FakeActivity(), EditorBridge())
    result = chat(assistant, message="fix the bug", conversation_id="c1")
    assert len(seen) == 2 and "also add a test" in seen[1][-1]  # it carried on with the new message
    assert result["answer"] == "answer 2"
    with use_scope(OWNER), pytest.raises(ConflictException):  # not working any more: send it normally
        assistant.add_message("c1", "late")


def test_background_command_tools_exist_and_plan_mode_cannot_start_them():
    model = RecordingModel()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), EditorBridge())
    chat(assistant, message="build the image")
    chat(assistant, message="plan", mode="plan")
    assert {"run_command", "command_output", "stop_command"} <= set(model.calls[0]["tools"])
    assert not {"run_command", "stop_command"} & set(model.calls[1]["tools"])


def test_chats_are_saved_and_can_be_opened_and_continued(tmp_path):
    from secondme.infrastructure.services.code_chat_store import FileCodeChatStore

    store = FileCodeChatStore(tmp_path)
    model = ScriptedChatModel([
        ToolCall(id="1", name="edit_file", arguments={"path": "app.py", "old_text": "hi", "new_text": "hello"}),
        ToolCall(id="2", name="run_command", arguments={"command": "pytest"}),
        "Changed app.py, tests pass.",
        "Yes, app.py says hello now.",
    ])
    bridge = EditorBridge()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), bridge, chats=store)
    image = {"media_type": "image/png", "data": "aGVsbG8="}

    def sink(event):
        if event["kind"] == "editor_tool":
            result = "exit 0\n3 passed" if event["tool"] == "run_command" else "edited app.py"
            asyncio.get_running_loop().call_soon(bridge.answer, event["id"], result, False)

    async def go(**kwargs):
        token = progress.set_sink(sink)
        try:
            return await assistant.chat(**kwargs)
        finally:
            progress.reset_sink(token)

    with use_scope(OWNER):
        first = asyncio.run(go(message="say hello in app.py", images=[image]))
        chat_id = first["conversation_id"]
        saved = store.list()
        assert saved[0]["id"] == chat_id and saved[0]["title"] == "say hello in app.py"
        assert "aGVsbG8=" not in json.dumps(store.get(chat_id))  # pictures are not saved

        opened = assistant.open_chat(chat_id)
        kinds = [item["type"] for item in opened["items"]]
        assert kinds == ["user", "diff", "command", "answer"]
        assert opened["items"][0]["text"].endswith("[1 image(s)]")
        assert opened["items"][1]["lines"] == [["-", "hi"], ["+", "hello"]]
        assert opened["items"][2] == {"type": "command", "command": "pytest", "output": "3 passed", "code": 0}

        restarted = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), bridge, chats=store)
        assistant = restarted  # the go() helper uses it: the chat continues after a restart
        asyncio.run(go(message="does it say hello?", conversation_id=chat_id))
        items = [i["type"] for i in restarted.open_chat(chat_id)["items"]]
        assert items == ["user", "diff", "command", "answer", "user", "answer"]  # the old turns were kept

        assert restarted.delete_chat(chat_id) == {"id": chat_id} and store.list() == []
        with pytest.raises(NotFoundException):
            restarted.open_chat(chat_id)


def test_chat_store_is_per_user_and_refuses_bad_ids(tmp_path):
    from secondme.infrastructure.services.code_chat_store import FileCodeChatStore

    store = FileCodeChatStore(tmp_path)
    with use_scope(OWNER):
        store.save({"id": "c1", "title": "mine", "messages": []})
        assert store.get("../../c1") is None and not store.delete("..")
        with pytest.raises(ValueError):
            store.save({"id": "../x", "messages": []})
    with use_scope(Scope(user_id="u2", workspace_id="w1", role="owner")):
        assert store.list() == [] and store.get("c1") is None


def test_history_endpoints(client):
    assert client.get(f"{API}/code/conversations").status_code == 200
    assert client.get(f"{API}/code/conversations/nope").status_code == 404
    assert client.delete(f"{API}/code/conversations/nope").status_code == 404
    bad = client.post(f"{API}/code/chat", json={"message": "hi", "conversation_id": "../x"})
    assert bad.status_code == 422


def test_out_of_steps_reports_progress_instead_of_no_answer():
    from corewishlib.ai import Message
    from corewishlib.ai.types import END_TURN, TOOL_USE, ChatResponse, Usage

    class Busy:  # keeps reading files until it is asked for a report
        async def complete(self, messages, tools=(), system=None):
            if "(Step limit reached)" in (messages[-1].content or ""):
                return ChatResponse(Message.assistant("Read app.py so far; next: fix the bug."), END_TURN, Usage(0, 0))
            call = ToolCall(id=f"r{len(messages)}", name="read_file", arguments={"path": "app.py"})
            return ChatResponse(Message.assistant("", tool_calls=[call]), TOOL_USE, Usage(0, 0))

    bridge = EditorBridge()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(Busy()), None, FakeActivity(), bridge, max_steps=3)
    assistant._models.max_iterations = 1
    result, calls = run_with_editor(assistant, bridge, "fix the bug", {"read_file": ("print('hi')", False)})
    assert result["answer"] == "Read app.py so far; next: fix the bug." and len(calls) == 3


PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 20


class FakeImages:
    def __init__(self, data=PNG):
        self.data, self.prompts = data, []

    def available(self):
        return True

    async def generate(self, prompt, size="1024x1024"):
        self.prompts.append((prompt, size))
        return self.data


def test_brain_creates_pictures_and_saves_them_in_the_users_files(client, monkeypatch):
    runtime = client.app.state.container.runtime
    monkeypatch.setattr(runtime, "images", FakeImages())
    monkeypatch.setattr(runtime, "audit", None)
    create_image = next(t for t in runtime.build_tools(["create_image"]))
    with use_scope(OWNER):
        result = asyncio.run(create_image.func(prompt="A red fox in the snow"))
        picture = result["files"][0]
        assert picture["kind"] == "image" and picture["name"].startswith("image_a_red_fox_in_the_snow")
        assert runtime.code_runner.path("w1", "u1", picture["name"]).read_bytes() == PNG

    monkeypatch.setattr(runtime, "images", None)
    from corewishlib.ai import ToolError
    with use_scope(OWNER), pytest.raises(ToolError, match="Image model"):
        asyncio.run(create_image.func(prompt="x"))


def test_code_chat_creates_a_picture_and_the_editor_saves_it():
    model = ScriptedChatModel([
        ToolCall(id="1", name="create_image", arguments={"prompt": "A minimal fox logo", "path": "assets/logo.jpg"}),
        "Saved the logo as assets/logo.png.",
    ])
    bridge = EditorBridge()
    images = FakeImages()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), bridge, images=images)
    result, calls = run_with_editor(assistant, bridge, "make a logo", {"save_image": ("saved the picture", False)})
    name, args = calls[0]
    assert name == "save_image" and args["path"] == "assets/logo.png"  # the real type's extension
    assert args["media_type"] == "image/png" and images.prompts == [("A minimal fox logo", "1024x1024")]
    assert result["answer"] == "Saved the logo as assets/logo.png."

    plan = RecordingModel()
    planner = CodeAssistant(FakeRuntime(), FakeModels(plan), None, FakeActivity(), EditorBridge(), images=images)
    chat(planner, message="plan a logo", mode="plan")
    assert "create_image" not in plan.calls[0]["tools"]  # plan mode only looks


def test_image_generator_reads_base64_and_retries_without_the_size(monkeypatch):
    import base64
    from types import SimpleNamespace as NS

    import httpx
    import openai

    from secondme.infrastructure.services.image_generator import OpenAICompatibleImageGenerator

    class Store:
        def get(self):
            return {"providers": [{"id": "p", "type": "openai", "base_url": "http://x/v1", "api_key": "k"}],
                    "image_provider_id": "p", "image_model": "flux"}

    sent = []

    async def generate(**params):
        sent.append(params)
        if "size" in params:
            raise openai.BadRequestError("bad size", response=httpx.Response(400, request=httpx.Request("POST", "http://x")),
                                         body=None)
        return NS(data=[NS(b64_json=base64.b64encode(PNG).decode(), url=None)])

    generator = OpenAICompatibleImageGenerator(Store())
    monkeypatch.setattr(generator, "_client", lambda provider: NS(images=NS(generate=generate)))
    assert generator.available() and asyncio.run(generator.generate("fox", "1536x1024")) == PNG
    assert sent[0]["size"] == "1536x1024" and "size" not in sent[1]


def test_web_search_query_is_written_by_the_model_also_for_the_first_message(client, monkeypatch):
    runtime = client.app.state.container.runtime

    class Online:
        is_online = True

        def __init__(self, answer):
            self.model = ScriptedChatModel([answer])

        def get_model(self, provider_id=None):
            return self.model

    message = "hi, could you please tell me what the newest features in python 3.14 are? thanks a lot"
    monkeypatch.setattr(runtime, "_models", Online("python 3.14 new features"))
    assert asyncio.run(runtime._search_query(message, [])) == "python 3.14 new features"
    monkeypatch.setattr(runtime, "_models", Online("NONE"))
    assert asyncio.run(runtime._search_query("thanks!", [])) == ""


def test_stopped_or_failed_work_is_remembered(tmp_path):
    """The files were already changed when the person pressed Stop: the next message must know what was done."""
    from corewishlib.ai import Message
    from corewishlib.ai.types import END_TURN, TOOL_USE, ChatResponse, Usage

    from secondme.infrastructure.services.code_chat_store import FileCodeChatStore

    edit = ToolCall(id="1", name="edit_file", arguments={"path": "app.py", "old_text": "hi", "new_text": "hello"})
    command = ToolCall(id="2", name="run_command", arguments={"command": "pytest"})

    class Model:
        def __init__(self):
            self.calls = []

        async def complete(self, messages, tools=(), system=None):
            self.calls.append(list(messages))
            if len(self.calls) <= 2:
                return ChatResponse(Message.assistant("", tool_calls=[[edit, command][len(self.calls) - 1]]), TOOL_USE, Usage(0, 0))
            if len(self.calls) == 3:
                raise RuntimeError("the model is down")
            return ChatResponse(Message.assistant("app.py says hello; the tests didn't finish."), END_TURN, Usage(0, 0))

    model, bridge = Model(), EditorBridge()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), bridge, chats=FileCodeChatStore(tmp_path))

    async def stopped():
        def sink(event):
            if event["kind"] == "editor_tool" and event["tool"] == "edit_file":
                asyncio.get_running_loop().call_soon(bridge.answer, event["id"], "edited app.py", False)
            elif event["kind"] == "editor_tool":  # the person presses Stop while the command runs
                asyncio.get_running_loop().call_soon(task.cancel)

        token = progress.set_sink(sink)
        try:
            task = asyncio.create_task(assistant.chat("say hello", conversation_id="c1"))
            await task
        finally:
            progress.reset_sink(token)

    with use_scope(OWNER), pytest.raises(asyncio.CancelledError):
        asyncio.run(stopped())
    with pytest.raises(RuntimeError):
        chat(assistant, message="go on", conversation_id="c1")
    result = chat(assistant, message="what did you do?", conversation_id="c1")

    seen = model.calls[-1]
    assert [m.content for m in seen if m.role == "user" and not m.tool_call_id] == ["say hello", "go on", "what did you do?"]
    results = {m.tool_call_id: m for m in seen if m.tool_call_id}
    assert results["1"].content == "edited app.py" and not results["1"].is_error
    assert results["2"].is_error and "stopped" in results["2"].content  # every tool call has a result: models insist on it
    assert "hello" in result["answer"]
    with use_scope(OWNER):
        kinds = [item["type"] for item in assistant.open_chat("c1")["items"]]
    assert kinds == ["user", "diff", "step", "answer", "user", "answer", "user", "answer"]


def test_every_message_gets_the_projects_memories():
    from types import SimpleNamespace as NS

    class Memory:
        async def project_context(self, project, query):
            return {"project": project, "related_knowledge": [],
                    "memories": [NS(project=project, kind="decision", importance=4, content="Indent with tabs")]}

    model = RecordingModel()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), Memory(), FakeActivity(), EditorBridge())
    first = chat(assistant, message="add a file", project="C:/code/Demo")
    chat(assistant, message="and another", project="C:/code/Demo", conversation_id=first["conversation_id"])
    assert all("Project memory: Demo" in call["system"] and "Indent with tabs" in call["system"] for call in model.calls)


class ReadingModel:
    """Reads one file per step, `steps` times, then answers; summarizes when asked."""

    def __init__(self, steps):
        self.steps, self.calls, self.summaries = steps, [], 0

    async def complete(self, messages, tools=(), system=None):
        from corewishlib.ai import Message
        from corewishlib.ai.types import END_TURN, TOOL_USE, ChatResponse, Usage

        if "summarize" in (system or ""):
            self.summaries += 1
            return ChatResponse(Message.assistant("SUMMARY: read some files"), END_TURN, Usage(0, 0))
        self.calls.append(list(messages))
        if len(self.calls) > self.steps:
            return ChatResponse(Message.assistant("Done."), END_TURN, Usage(0, 0))
        call = ToolCall(id=f"r{len(self.calls)}", name="read_file", arguments={"path": f"f{len(self.calls)}.py"})
        return ChatResponse(Message.assistant("", tool_calls=[call]), TOOL_USE, Usage(0, 0))


def test_a_long_task_shortens_old_tool_results_to_fit_the_context():
    from secondme.application.code.assistant import estimate_tokens

    model, bridge = ReadingModel(steps=12), EditorBridge()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), bridge, compact_at=6000, max_steps=50)
    content = "first line\n" + "x" * 4000  # about 1000 tokens
    result, _ = run_with_editor(assistant, bridge, "read everything", {"read_file": (content, False)})
    assert result["answer"] == "Done." and model.summaries == 0  # no extra model calls needed
    assert max(estimate_tokens(messages) for messages in model.calls) <= 6000
    last = [m for m in model.calls[-1] if m.tool_call_id]
    assert len(last) == 12 and last[-1].content == content  # the newest results are complete
    assert last[0].content.startswith("first line\n") and "shortened" in last[0].content


def test_a_long_task_is_summarized_when_shortening_is_not_enough():
    model, bridge = ReadingModel(steps=6), EditorBridge()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), bridge, compact_at=5000, max_steps=50)
    content = "y" * 8000  # about 2000 tokens
    result, _ = run_with_editor(assistant, bridge, "read everything", {"read_file": (content, False)})
    assert result["answer"] == "Done." and model.summaries >= 1
    last = model.calls[-1]
    assert "SUMMARY: read some files" in last[0].content and "read everything" in last[0].content  # the request is kept
    assert last[-1].content == content  # what it just read is still there
    assert last[1].role == "assistant" and last[1].tool_calls  # user, assistant, results: a valid conversation


def test_one_step_bigger_than_the_context_limit_is_not_cut():
    """More parallel reads in one step than are kept complete: the model hasn't seen them yet."""
    from corewishlib.ai import Message
    from corewishlib.ai.types import END_TURN, TOOL_USE, ChatResponse, Usage

    seen = []

    class Model:
        async def complete(self, messages, tools=(), system=None):
            assert "summarize" not in (system or "")
            seen.append(list(messages))
            if len(seen) > 1:
                return ChatResponse(Message.assistant("Done."), END_TURN, Usage(0, 0))
            calls = [ToolCall(id=f"r{i}", name="read_file", arguments={"path": f"f{i}.py"}) for i in range(12)]
            return ChatResponse(Message.assistant("", tool_calls=calls), TOOL_USE, Usage(0, 0))

    bridge = EditorBridge()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(Model()), None, FakeActivity(), bridge, compact_at=1000)
    run_with_editor(assistant, bridge, "read them", {"read_file": ("z" * 4000, False)})
    assert [m.content for m in seen[1] if m.tool_call_id] == ["z" * 4000] * 12


def test_a_silent_code_chat_keeps_its_connection_open(client, monkeypatch):
    from corewishlib.ai import Message
    from corewishlib.ai.types import END_TURN, ChatResponse, Usage

    from secondme.api.routes.code import code_chat

    class Slow:
        async def complete(self, messages, tools=(), system=None):
            await asyncio.sleep(0.5)
            return ChatResponse(Message.assistant("Thought about it."), END_TURN, Usage(0, 0))

    monkeypatch.setattr(code_chat, "KEEP_ALIVE_SECONDS", 0.1)
    monkeypatch.setattr(client.app.state.container.models, "get_model", lambda provider_id=None: Slow())
    with client.stream("POST", f"{API}/code/chat", json={"message": "think"}) as response:
        lines = [line for line in response.iter_lines() if line]
    assert lines.count(": ping") >= 2
    assert json.loads(lines[-1][6:])["data"]["answer"] == "Thought about it."


def test_the_projects_rules_reach_the_model(client, monkeypatch):
    model = RecordingModel()
    monkeypatch.setattr(client.app.state.container.models, "get_model", lambda provider_id=None: model)
    response = client.post(f"{API}/code/chat", json={"message": "hi", "rules": "## AGENTS.md\nWrite Turkish comments."})
    assert response.status_code == 200 and "Write Turkish comments." in model.calls[-1]["system"]
    client.post(f"{API}/code/chat", json={"message": "hi"})
    assert "rules for assistants" not in model.calls[-1]["system"]
    assert client.post(f"{API}/code/chat", json={"message": "hi", "rules": "x" * 20001}).status_code == 422


def test_a_chat_goes_on_after_an_answer_cut_at_the_token_limit():
    """The agent doesn't run the tool calls of a cut answer; without a result the model would refuse every next message."""
    from corewishlib.ai import Message
    from corewishlib.ai.types import MAX_TOKENS, ChatResponse

    call = ToolCall(id="1", name="write_file", arguments={"path": "big.py"})
    model = ScriptedChatModel([ChatResponse(Message.assistant("Writing", tool_calls=[call]), MAX_TOKENS), "Continuing."])
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), EditorBridge())
    first = chat(assistant, message="write a big file")
    chat(assistant, message="go on", conversation_id=first["conversation_id"])
    assert [m.role for m in model.calls[1]] == ["user", "assistant", "tool", "assistant", "user"]
    assert model.calls[1][2].tool_call_id == "1" and model.calls[1][2].is_error


def test_todos_questions_and_multi_edit_reach_the_editor_and_the_history(tmp_path):
    from secondme.infrastructure.services.code_chat_store import FileCodeChatStore

    edits = [{"old_text": "a", "new_text": "b"}, {"old_text": "c", "new_text": "d\ne", "replace_all": True}]
    model = ScriptedChatModel([
        ToolCall(id="1", name="update_todos",
                 arguments={"todos": [{"content": "Ask", "status": "in_progress"}, {"content": "Edit"}]}),
        ToolCall(id="2", name="ask_user",
                 arguments={"question": "Which?", "options": ["Fast", {"label": "Safe", "description": "slower"}]}),
        ToolCall(id="3", name="multi_edit", arguments={"path": "a.py", "edits": json.dumps(edits)}),  # some models send lists as text
        ToolCall(id="4", name="multi_edit", arguments={"path": "a.py", "edits": [{"old": "x"}]}),
        "Done.",
    ])
    bridge, events = EditorBridge(), []
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), bridge, chats=FileCodeChatStore(tmp_path))

    def sink(event):
        events.append(event)
        if event["kind"] == "editor_tool":
            answer = "The user picked: Safe" if event["tool"] == "ask_user" else "edited a.py"
            asyncio.get_running_loop().call_soon(bridge.answer, event["id"], answer, False)

    async def go():
        token = progress.set_sink(sink)
        try:
            return await assistant.chat("change it", "c1")
        finally:
            progress.reset_sink(token)

    with use_scope(OWNER):
        asyncio.run(go())
        items = assistant.open_chat("c1")["items"]

    todos = [{"content": "Ask", "status": "in_progress"}, {"content": "Edit", "status": "pending"}]
    assert [e["todos"] for e in events if e["kind"] == "todos"] == [todos]
    calls = [(e["tool"], e["arguments"]) for e in events if e["kind"] == "editor_tool"]
    assert calls[0] == ("ask_user", {"question": "Which?", "multiple": False, "options": [
        {"label": "Fast", "description": ""}, {"label": "Safe", "description": "slower"}]})
    assert calls[1] == ("multi_edit", {"path": "a.py", "edits": [{**edits[0], "replace_all": False}, edits[1]]})
    assert len(calls) == 2 and "old_text" in model.calls[4][-1].content  # the wrong one never reached the editor
    assert [i["type"] for i in items] == ["user", "todos", "answered", "diff", "step", "answer"]
    assert items[1]["todos"] == todos and items[2]["answer"] == "The user picked: Safe"
    assert items[3]["lines"] == [["-", "a"], ["+", "b"], ["-", "c"], ["+", "d"], ["+", "e"]]


def test_plan_mode_can_ask_but_sub_agents_cannot():
    model = RecordingModel()
    assistant = CodeAssistant(FakeRuntime(), FakeModels(model), None, FakeActivity(), EditorBridge())
    chat(assistant, message="plan it", mode="plan")
    assert "ask_user" in model.calls[0]["tools"] and "multi_edit" not in model.calls[0]["tools"]
    assert not {"ask_user", "update_todos", "multi_edit"} & {t.name for t in assistant._subagent_tools()}


def test_the_picked_model_is_used_and_an_unknown_one_falls_back():
    for picked, used in (("qwen", "qwen"), ("gone", None), ("", None)):
        models = FakeModels(ScriptedChatModel(["ok"]))
        chat(CodeAssistant(FakeRuntime(), models, None, FakeActivity(), EditorBridge()), message="hi", model=picked)
        assert set(models.asked) == {used}


def test_the_chat_lists_the_configured_models(client):
    response = client.get(f"{API}/code/models")
    assert response.status_code == 200 and isinstance(response.json()["data"], list)


def test_what_it_said_between_the_steps_is_in_the_history():
    from corewishlib.ai import Message

    from secondme.application.code.assistant import history_items

    read = ToolCall(id="1", name="read_file", arguments={"path": "a"})
    items = history_items([Message.user("fix it"), Message.assistant("I look first.", [read]), Message.tool("1", "x"),
                           Message.assistant("Fixed.")])
    assert [i["type"] for i in items] == ["user", "text", "step", "answer"] and items[1]["text"] == "I look first."


def test_the_model_thinks_unless_the_person_turned_it_off():
    efforts = []

    class Model:
        async def complete(self, messages, tools=(), system=None):
            efforts.append(model_options.effort())
            return ChatResponse(Message.assistant("ok"), "end_turn", Usage(0, 0))

    assistant = CodeAssistant(FakeRuntime(), FakeModels(Model()), None, FakeActivity(), EditorBridge())
    with use_scope(OWNER):
        for picked in ("", "low", "off"):
            asyncio.run(assistant.chat("hi", effort=picked))

    assert efforts == ["high", "low", "off"]


def test_a_self_hosted_model_only_gets_levels_that_make_it_think():
    class Store:
        def get(self):
            return {"providers": [{"id": "local", "type": "openai", "model": "m", "base_url": "http://localhost:1/v1"},
                                  {"id": "openai", "type": "openai", "model": "m", "api_key": "k"}]}

    models = ModelProvider(Store())

    assert model_options.closest("medium", models.get_model("local")._efforts) == "high"
    assert model_options.closest("max", models.get_model("local")._efforts) == "xhigh"
    assert model_options.closest("medium", models.get_model("openai")._efforts) == "medium"
