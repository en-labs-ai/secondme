"""The brain's answer streams word by word; tool calls split across chunks are rebuilt exactly."""

import asyncio
import json

import httpx2 as httpx  # the openai SDK in use is built on httpx2
import openai

from corewishlib.ai import Message

from secondme.application.common import progress
from secondme.infrastructure.services.streaming_models import StreamingOpenAIChatModel
from secondme.infrastructure.services.thinking import ThinkSplitter, without_thinking


def _sse(chunks):
    body = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
    return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body.encode())


def _chunk(delta, finish=None):
    return {"id": "c", "object": "chat.completion.chunk", "created": 0, "model": "m",
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}


def _model(chunks):
    transport = httpx.MockTransport(lambda request: _sse(chunks))
    client = openai.AsyncOpenAI(api_key="k", base_url="http://llm.test/v1",
                                http_client=openai.DefaultAsyncHttpxClient(transport=transport))
    return StreamingOpenAIChatModel("m", client=client)


def test_text_streams_as_tokens():
    events = []
    model = _model([_chunk({"role": "assistant", "content": "Merhaba"}), _chunk({"content": " dünya"}), _chunk({}, "stop")])

    async def run():
        token = progress.set_sink(events.append)
        try:
            with progress.streaming(True):
                return await model.complete([Message.user("selam")])
        finally:
            progress.reset_sink(token)

    response = asyncio.run(run())
    assert response.message.content == "Merhaba dünya" and response.stop_reason == "end_turn"
    assert [e["kind"] for e in events] == ["turn", "token", "token"]
    assert "".join(e["message"] for e in events if e["kind"] == "token") == "Merhaba dünya"


def test_tool_call_split_across_chunks():
    model = _model([
        _chunk({"role": "assistant", "tool_calls": [{"index": 0, "id": "call_1", "type": "function",
                                                     "function": {"name": "weather", "arguments": '{"pla'}}]}),
        _chunk({"tool_calls": [{"index": 0, "function": {"arguments": 'ce": "Bursa"}'}}]}),
        _chunk({}, "tool_calls"),
    ])

    async def run():
        token = progress.set_sink(lambda e: None)
        try:
            with progress.streaming(True):
                return await model.complete([Message.user("hava?")])
        finally:
            progress.reset_sink(token)

    response = asyncio.run(run())
    call = response.message.tool_calls[0]
    assert response.stop_reason == "tool_use" and call.name == "weather" and call.arguments == {"place": "Bursa"}


def test_silent_when_not_streaming():
    events = []
    model = _model([])  # would fail if it tried to stream
    model.client = None

    async def run():
        token = progress.set_sink(events.append)
        try:
            return progress.is_streaming()
        finally:
            progress.reset_sink(token)

    assert asyncio.run(run()) is False and events == []


def _stream(chunks):
    """What the person sees for these chunks: (events, response)."""
    events = []
    model = _model(chunks)

    async def run():
        token = progress.set_sink(events.append)
        try:
            with progress.streaming(True):
                return await model.complete([Message.user("hi")])
        finally:
            progress.reset_sink(token)

    return events, asyncio.run(run())


def _seen(events):
    text = {"thinking_token": "", "token": ""}
    for e in events:
        if e["kind"] == "thought":
            text = {"thinking_token": text["thinking_token"] + text["token"], "token": ""}
        elif e["kind"] in text:
            text[e["kind"]] += e["message"]
    return text["thinking_token"].strip(), text["token"]


def test_thinking_is_shown_apart_from_the_answer():
    for name in ("reasoning_content", "reasoning"):  # both names are in use (vLLM renamed it)
        events, response = _stream([_chunk({name: "Let me "}), _chunk({name: "see"}), _chunk({"content": "42"}), _chunk({}, "stop")])
        assert _seen(events) == ("Let me see", "42") and response.message.content == "42"


def test_think_tags_never_reach_the_answer():
    raw = "<think>\nIs a < b?\nYes.\n</think>\n\nIt is **true**.\n"
    for size in (1, 3, 7, len(raw)):  # wherever the server cuts the text
        events, response = _stream([_chunk({"content": raw[i:i + size]}) for i in range(0, len(raw), size)] + [_chunk({}, "stop")])
        assert _seen(events) == ("Is a < b?\nYes.", "It is **true**.\n"), size
        assert response.message.content == "It is **true**.\n"
        assert "think" not in json.dumps(response.message.provider_data)  # not sent back with the next message
        events, response = _stream([_chunk({"content": c}) for c in raw.removeprefix("<think>\n")] + [_chunk({}, "stop")])
        assert _seen(events) == ("Is a < b?\nYes.", "It is **true**.\n") and response.message.content == "It is **true**.\n"


def test_an_answer_about_think_tags_is_left_alone():
    for text in ("Qwen writes `<think>` and `</think>` around it.", "Like this:\n<think>\nhm\n</think>\nand then the answer",
                 "a < b", "<thin", "  ", "\n</thin", "Done.\n"):
        splitter = ThinkSplitter()
        events = [e for c in text for e in splitter.feed(c)] + splitter.end()
        assert "".join(t for _, t in events) == text and {k for k, _ in events} <= {"token"}, text
        assert without_thinking(text) == text


def test_thinking_is_removed_from_answers_that_are_not_streamed():
    body = {"id": "c", "object": "chat.completion", "created": 0, "model": "m", "choices": [
        {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "<think>hm</think>\nOK"}}]}
    client = openai.AsyncOpenAI(api_key="k", base_url="http://llm.test/v1", http_client=openai.DefaultAsyncHttpxClient(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=body))))
    response = asyncio.run(StreamingOpenAIChatModel("m", client=client).complete([Message.user("hi")]))
    assert response.message.content == "OK" and "think" not in json.dumps(response.message.provider_data)
