"""The harness's OpenAI client with a fixed reasoning effort, for cells that name one (models.reasoning_effort).

The pinned harness's OpenAILLM sends no reasoning_effort, so a reasoning model runs at its API default. Plan F10 of the
ontology-sql preregistration fixes one effort per model in every arm (eval/runner/ontology-sql/models.ts
REASONING_SETTING). cell.py builds this client only when the cell names an effort for an OpenAI reader or co-judge;
every other cell keeps the harness's own client and its requests unchanged. The request is the harness's, plus
`reasoning_effort`.
"""
from __future__ import annotations

import json
import time

from memory_bench.llm.base import Schema
from memory_bench.llm.openai import _MAX_RETRIES, _RETRY_BASE_DELAY, OpenAILLM

EFFORTS = ("minimal", "low", "medium", "high", "xhigh")


class OpenAIReasoningLLM(OpenAILLM):
    def __init__(self, model: str, reasoning_effort: str):
        if reasoning_effort not in EFFORTS:
            raise ValueError(f"reasoning_effort {reasoning_effort!r} is not one of {', '.join(EFFORTS)}")
        super().__init__(model)
        self.reasoning_effort = reasoning_effort

    def generate(self, prompt: str, schema: Schema) -> dict:
        schema_json = {"type": "object", "properties": schema.properties, "required": schema.required,
                       "additionalProperties": False}
        delay = _RETRY_BASE_DELAY
        last_exc = None
        for attempt in range(_MAX_RETRIES):
            try:
                response = self._client.chat.completions.create(
                    model=self._model,
                    messages=[{"role": "user", "content": prompt}],
                    response_format={"type": "json_schema",
                                     "json_schema": {"name": "response", "schema": schema_json, "strict": True}},
                    reasoning_effort=self.reasoning_effort,
                )
                return json.loads(response.choices[0].message.content)
            except Exception as e:
                last_exc = e
                msg = str(e)
                if ("429" in msg or "rate" in msg.lower()) and attempt < _MAX_RETRIES - 1:
                    time.sleep(delay)
                    delay *= 2
                    continue
                raise
        raise RuntimeError(f"OpenAI request failed after {_MAX_RETRIES} retries: {last_exc}")
