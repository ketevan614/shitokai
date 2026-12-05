"""Claude access for the agent service: one client, one cheap model, a hard spend cap.

LLM_MODE=mock makes every call raise LLMUnavailable; each caller has a plain-code fallback,
so the whole service runs (and its tests pass) without spending anything.
"""
from __future__ import annotations

import json
import os
import threading
from typing import Any

import anthropic

from .config import settings

# USD per million tokens (input, output). Used only for the local spend cap.
PRICES = {
    "claude-haiku-5-5": (0.10, 0.50),
    "claude-sonnet-5-5": (2.00, 10.00),
    "claude-opus-5-5": (4.00, 20.00),
}


class LLMUnavailable(Exception):
    """No usable LLM output: mock mode, the spend cap, a refusal, or an API failure."""


class LLM:
    def __init__(self) -> None:
        s = settings()
        self.model, self.mode, self.budget_usd = s.llm_model, s.llm_mode, s.llm_budget_usd
        # Photos can go to a stronger model than the chat loop without changing anything else.
        self.vision_model = os.getenv("LLM_VISION_MODEL", "") or s.llm_model
        # The user-facing Georgian chat can run on a stronger model than the utility calls.
        self.chat_model = os.getenv("LLM_CHAT_MODEL", "") or s.llm_model
        self.spent_usd = 0.0
        self.calls = 0
        self._lock = threading.Lock()
        self._client: anthropic.Anthropic | None = None

    @property
    def client(self) -> anthropic.Anthropic:
        if self._client is None:
            self._client = anthropic.Anthropic()  # key from ANTHROPIC_API_KEY
        return self._client

    def _track(self, usage: Any, model: str) -> None:
        price_in, price_out = PRICES.get(model, (4.00, 20.00))
        cached = getattr(usage, "cache_read_input_tokens", 0) or 0
        written = getattr(usage, "cache_creation_input_tokens", 0) or 0
        cost = (usage.input_tokens * price_in + cached * price_in * 0.1 + written * price_in * 1.25
                + usage.output_tokens * price_out) / 1_000_000
        with self._lock:
            self.spent_usd += cost
            self.calls += 1

    def create(self, *, effort: str = "low", max_tokens: int = 4000, model: str | None = None,
               **kwargs: Any) -> anthropic.types.Message:
        """One Messages API call on the configured model (or `model`). Raises LLMUnavailable
        instead of calling when the mode is mock or the spend cap is reached."""
        if self.mode != "live":
            raise LLMUnavailable("LLM_MODE is not live")
        if self.spent_usd >= self.budget_usd:
            raise LLMUnavailable(f"LLM spend cap reached (${self.budget_usd:.2f})")
        output_config = {"effort": effort, **kwargs.pop("output_config", {})}
        try:
            response = self.client.messages.create(
                model=model or self.model, max_tokens=max_tokens, output_config=output_config, **kwargs)
        except anthropic.RateLimitError as e:
            raise LLMUnavailable("rate limited") from e
        except anthropic.APIStatusError as e:
            raise LLMUnavailable(f"API error {e.status_code}: {e.message}") from e
        except anthropic.APIConnectionError as e:
            raise LLMUnavailable("network error") from e
        self._track(response.usage, model or self.model)
        return response

    def structured(self, *, system: str, content: Any, schema: dict, effort: str = "low",
                   max_tokens: int = 2000, model: str | None = None) -> dict:
        """A no-tools call that must return JSON matching `schema`."""
        response = self.create(
            effort=effort, max_tokens=max_tokens, system=system, model=model,
            messages=[{"role": "user", "content": content}],
            output_config={"format": {"type": "json_schema", "schema": schema}},
        )
        if response.stop_reason in ("refusal", "max_tokens"):
            raise LLMUnavailable(f"no usable output ({response.stop_reason})")
        text = next((b.text for b in response.content if b.type == "text"), None)
        if text is None:
            raise LLMUnavailable("no text block in the response")
        try:
            return json.loads(text)
        except json.JSONDecodeError as e:
            raise LLMUnavailable("output was not valid JSON") from e

    def stats(self) -> dict:
        return {"model": self.chat_model, "utilityModel": self.model, "mode": self.mode, "calls": self.calls,
                "spentUsd": round(self.spent_usd, 4), "budgetUsd": self.budget_usd}


_llm: LLM | None = None


def get_llm() -> LLM:
    global _llm
    if _llm is None:
        _llm = LLM()
    return _llm
