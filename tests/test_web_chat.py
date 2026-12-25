"""Chat with web search: SecondMe searches and reads pages first, the answer comes with sources."""

import asyncio
import json
from types import SimpleNamespace

import pytest

from corewishlib.ai import Message
from corewishlib.ai.types import END_TURN, ChatResponse

from conftest import API, data
from secondme.api.routes.brain.chat_stream import chat_stream
from secondme.application.brain.dto import ChatDTO
from secondme.application.common import progress
from secondme.application.common.scope import use_scope


class FakeWeb:
    def __init__(self, ok=True):
        self.ok = ok
        self.queries = []

    def available(self):
        return True

    async def search(self, query, limit=5):
        self.queries.append(query)
        if not self.ok:
            raise RuntimeError("DuckDuckGo blocked the request")
        return [{"title": "Erdal Nayir — AI engineer", "url": "https://example.com/erdal", "snippet": "Works on AI."},
                {"title": "Profile", "url": "https://example.org/p", "snippet": "Bursa."}]


@pytest.fixture()
def web(client):
    runtime = client.app.state.container.runtime
    original = runtime.web
    runtime.web = FakeWeb()
    yield runtime.web
    runtime.web = original


def test_web_mode_searches_first_and_returns_sources(client, web):
    r = data(client.post(f"{API}/brain/chat", json={"message": "Erdal Nayir kimdir", "web": True}))
    assert web.queries == ["Erdal Nayir kimdir"]
    assert [s["url"] for s in r["sources"]] == ["https://example.com/erdal", "https://example.org/p"]
    assert r["tools_used"][0] == "web_search" and not r["web_error"]
    # a short follow-up keeps the subject of the previous question in the search
    data(client.post(f"{API}/brain/chat", json={"message": "nerede okudu", "web": True,
                                                "conversation_id": r["conversation_id"]}))
    assert web.queries[-1] == "Erdal Nayir kimdir nerede okudu"


def test_without_web_mode_nothing_is_searched_up_front(client, web):
    r = data(client.post(f"{API}/brain/chat", json={"message": "hello"}))
    assert web.queries == [] and r["sources"] == []


def test_web_failure_is_reported(client, web):
    web.ok = False
    r = data(client.post(f"{API}/brain/chat", json={"message": "Musa Peker kimdir", "web": True}))
    assert "blocked" in r["web_error"] and r["sources"] == []


def test_answer_checks(client, monkeypatch):
    import asyncio

    from secondme.infrastructure.connectors import clients

    runtime = client.app.state.container.runtime

    async def alive(url, hooks=None):
        return "made-up" not in url

    monkeypatch.setattr(clients, "url_alive", alive)

    class Execution:
        name, arguments, result = "web_search", {}, "https://made-up.example/returned-by-a-tool"

    answer = "See https://made-up.example/invented and https://made-up.example/returned-by-a-tool and https://ok.example/x."
    dead = asyncio.run(runtime._dead_links(answer, [Execution()], []))
    assert dead == ["https://made-up.example/invented"]  # tool-returned links are trusted, real ones pass

    class Reviewer:
        async def complete(self, messages, tools=(), system=None):
            content = 'Sure: {"ok": false, "issues": ["The sales total 999 is not in the tool results"]}'
            return type("R", (), {"message": type("M", (), {"content": content})()})()

    monkeypatch.setattr(runtime._models, "get_model", lambda provider_id=None: Reviewer())
    issues = asyncio.run(runtime._review("sum the sales", "Total is 999", [Execution()], []))
    assert issues == ["The sales total 999 is not in the tool results"]


def test_chat_streams_live_steps(client, web):
    events = []
    with client.stream("POST", f"{API}/brain/chat/stream", json={"message": "Erdal Nayir kimdir", "web": True}) as response:
        assert response.status_code == 200 and response.headers["content-type"].startswith("text/event-stream")
        for line in response.iter_lines():
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))
    kinds = [e.get("kind") for e in events if e["type"] == "progress"]
    assert kinds[0] == "thinking" and "web" in kinds
    assert any("Searching the web" in e.get("message", "") for e in events if e["type"] == "progress")
    assert events[-1]["type"] == "done" and events[-1]["data"]["sources"]


class SlowModel:
    """Writes until it is stopped; answers the next message normally. Keeps what it was sent."""

    def __init__(self, fails=False):
        self.fails, self.stopped, self.seen = fails, False, []

    async def complete(self, messages, tools=(), system=None):
        self.seen.append([m.content for m in messages])
        if len(self.seen) > 1:
            return ChatResponse(Message.assistant("Going on."), END_TURN)
        if self.fails:
            raise RuntimeError("the model is down")
        try:
            while True:
                progress.emit("token", "word ")
                await asyncio.sleep(0.02)
        except asyncio.CancelledError:
            self.stopped = True
            raise


@pytest.mark.parametrize("fails", [False, True])
def test_a_stopped_or_failed_answer_stops_the_work_and_the_chat_goes_on(client, admin_scope, monkeypatch, fails):
    """The Stop button closes the stream. The model must stop too, and "go on" must still make sense."""
    model = SlowModel(fails)
    container = client.app.state.container
    monkeypatch.setattr(container.models, "get_model", lambda provider_id=None: model)
    monkeypatch.setattr(container.runtime, "_verify_enabled", lambda: False)

    async def run():
        events = []
        stream = (await chat_stream(ChatDTO(message="Plan my week"), SimpleNamespace(app=client.app))).body_iterator
        async for chunk in stream:
            if chunk.startswith("data: "):
                events.append(json.loads(chunk[6:]))
                if events[-1].get("kind") == "token":
                    break
        await stream.aclose()
        await asyncio.sleep(0.05)
        return events, await container.runtime.chat("go on", events[0]["conversation_id"])

    with use_scope(admin_scope):
        events, again = asyncio.run(run())
    assert events[0]["type"] == "start" and again["answer"] == "Going on."
    assert events[-1]["type"] == "error" if fails else model.stopped
    before, note, now = model.seen[1][-3:]
    assert before == "Plan my week" and "stopped or failed" in note and now == "go on"
