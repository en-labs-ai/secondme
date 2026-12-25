"""List-models use case: the configured models a code chat can use."""

from dataclasses import dataclass

from corewishlib.cqrs import Query

from secondme.application.code.assistant import CodeAssistant


@dataclass(slots=True)
class ListCodeModelsQuery(Query):
    pass


class ListCodeModelsHandler:
    def __init__(self, assistant: CodeAssistant):
        self._assistant = assistant

    async def handle(self, query: ListCodeModelsQuery) -> list[dict]:
        return self._assistant.models()
