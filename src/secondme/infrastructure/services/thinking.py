"""Tells what a model thinks from what it answers, when both come as one text.

Servers without a reasoning parser (vLLM, Ollama...) send what Qwen, DeepSeek and others think as
"<think>...</think>" at the start of the text, often without the opening tag. Only a tag at the start, or a
closing tag at the start of a line, counts: an answer can be about these tags.
"""

from __future__ import annotations

OPEN, CLOSE = "<think>", "</think>"


class ThinkSplitter:
    def __init__(self) -> None:
        self.answer = ""
        self._held = ""  # may be the beginning of a tag: kept back until that is clear
        self._phase = "start"  # start -> thinking or answer; after the closing tag: gap (blank lines) -> done

    def feed(self, piece: str) -> list[tuple[str, str]]:
        """The next piece of text -> progress events: ("thinking_token", text), ("token", text), or
        ("thought", ""): what went out as "token" so far was thinking after all."""
        self._held += piece
        events: list[tuple[str, str]] = []
        if self._phase == "start":
            text = self._held.lstrip()
            if OPEN.startswith(text) or CLOSE.startswith(text):
                return events
            self._phase = "thinking" if text.startswith(OPEN) else "gap" if text.startswith(CLOSE) else "answer"
            if self._phase != "answer":
                self._held = text.removeprefix(OPEN).removeprefix(CLOSE)
        if self._phase == "thinking":
            text, closed = self._until(CLOSE)
            if text:
                events.append(("thinking_token", text))
            if closed:
                self._phase = "gap"
        elif self._phase == "answer":
            text, closed = self._until("\n" + CLOSE)
            if closed and OPEN in self.answer + text:  # the answer is about these tags
                text, closed, self._phase = f"{text}\n{CLOSE}", False, "done"
            self._write(text, events)
            if closed:
                events.append(("thought", ""))
                self.answer, self._phase = "", "gap"
        if self._phase == "gap":
            self._held = self._held.lstrip()
            if self._held:
                self._phase = "done"
        if self._phase == "done":
            text, self._held = self._held, ""
            self._write(text, events)
        return events

    def end(self) -> list[tuple[str, str]]:
        """The text is complete: what was held back is no tag."""
        events: list[tuple[str, str]] = []
        text, self._held = self._held, ""
        if self._phase == "thinking" and text:
            events.append(("thinking_token", text))
        elif self._phase != "gap":
            self._write(text, events)
        return events

    def _write(self, text: str, events: list) -> None:
        if text:
            self.answer += text
            events.append(("token", text))

    def _until(self, tag: str) -> tuple[str, bool]:
        """Take the held text up to *tag* (and whether it came); the possible beginning of a tag stays held."""
        text, found, rest = self._held.partition(tag)
        if not found:
            keep = next((n for n in range(min(len(tag) - 1, len(text)), 0, -1) if tag.startswith(text[-n:])), 0)
            text, rest = text[:len(text) - keep], text[len(text) - keep:]
        self._held = rest
        return text, bool(found)


def without_thinking(text: str) -> str:
    """A complete text without what the model thought."""
    splitter = ThinkSplitter()
    splitter.feed(text)
    splitter.end()
    return splitter.answer
