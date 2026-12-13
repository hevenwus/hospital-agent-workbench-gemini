"""Unified LLM factory with primary DeepSeek + optional fallback gateway."""
from __future__ import annotations

import logging
from functools import lru_cache
from typing import Any

from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.tools import BaseTool
from langchain_openai import ChatOpenAI

from app.config import get_settings

logger = logging.getLogger("hospital-agent.llm")


class DeepSeekChatOpenAI(ChatOpenAI):
    """ChatOpenAI that round-trips DeepSeek ``reasoning_content``.

    DeepSeek thinking-mode models return ``reasoning_content`` next to
    ``content``/``tool_calls`` and reject the follow-up turn with HTTP 400
    ("The `reasoning_content` in the thinking mode must be passed back to the
    API") unless that field is echoed back on the assistant message.

    langchain-openai keeps responses in ``additional_kwargs`` only for fields it
    knows about (``tool_calls``, ``function_call``, ``audio`` ...) and
    ``_convert_message_to_dict`` ignores everything else, so we:

    1. capture ``reasoning_content`` in ``_create_chat_result`` -> additional_kwargs;
    2. re-inject it into the outgoing payload in ``_get_request_payload``.
    """

    def _create_chat_result(self, response: Any, generation_info: dict | None = None):
        result = super()._create_chat_result(response, generation_info)

        try:
            raw = (
                response
                if isinstance(response, dict)
                else response.model_dump(warnings=False)
            )
            for generation, choice in zip(result.generations, raw.get("choices") or []):
                reasoning = _reasoning_content_of(choice)
                if reasoning:
                    generation.message.additional_kwargs["reasoning_content"] = reasoning
        except Exception as e:  # never break a successful call over this
            logger.debug("capture reasoning_content failed: %s", e)

        return result

    def _get_request_payload(
        self, input_: Any, *, stop: list[str] | None = None, **kwargs: Any
    ) -> dict:
        payload = super()._get_request_payload(input_, stop=stop, **kwargs)

        messages = payload.get("messages")
        if not isinstance(messages, list):
            # Responses API / non chat-completions payloads have a different shape.
            return payload

        lc_messages = self._convert_input(input_).to_messages()
        if len(lc_messages) != len(messages):
            return payload

        for lc_message, message_dict in zip(lc_messages, messages):
            if message_dict.get("role") != "assistant":
                continue
            reasoning = (getattr(lc_message, "additional_kwargs", None) or {}).get(
                "reasoning_content"
            )
            if reasoning:
                message_dict["reasoning_content"] = reasoning
        return payload

    def _convert_chunk_to_generation_chunk(
        self,
        chunk: Any,
        default_chunk_class: type,
        base_generation_info: dict | None,
    ) -> Any:
        """Streaming parity: accumulate ``delta.reasoning_content`` per chunk."""
        generation_chunk = super()._convert_chunk_to_generation_chunk(
            chunk, default_chunk_class, base_generation_info
        )
        if generation_chunk is None:
            return None
        try:
            raw = chunk if isinstance(chunk, dict) else chunk.model_dump(warnings=False)
            choices = raw.get("choices") or raw.get("chunk", {}).get("choices") or []
            delta = choices[0].get("delta") if choices else None
            if delta is not None and not isinstance(delta, dict):
                delta = delta.model_dump(warnings=False)
            reasoning = delta.get("reasoning_content") if isinstance(delta, dict) else None
            if reasoning:
                message = generation_chunk.message
                merged = f"{message.additional_kwargs.get('reasoning_content') or ''}{reasoning}"
                message.additional_kwargs["reasoning_content"] = merged
        except Exception as e:  # pragma: no cover - never break streaming
            logger.debug("stream reasoning_content capture failed: %s", e)
        return generation_chunk


def _reasoning_content_of(choice: Any) -> str | None:
    """Pull ``reasoning_content`` from a response choice (dict or openai SDK object)."""
    message = (
        choice.get("message")
        if isinstance(choice, dict)
        else getattr(choice, "message", None)
    )
    if message is None:
        dump = getattr(choice, "model_dump", None)
        if callable(dump):
            message = (dump(warnings=False) or {}).get("message")
    if message is None:
        return None

    if isinstance(message, dict):
        value = message.get("reasoning_content")
    else:
        value = getattr(message, "reasoning_content", None)
        if value is None:
            value = (getattr(message, "model_extra", None) or {}).get("reasoning_content")
    return value if isinstance(value, str) and value else None


def has_llm_key() -> bool:
    return get_settings().llm_configured


def has_primary_llm_key() -> bool:
    s = get_settings()
    return bool(s.deepseek_api_key and s.deepseek_api_key.strip())


def has_fallback_llm_key() -> bool:
    return get_settings().fallback_llm_configured


def _client_class(base_url: str | None, model: str | None) -> type[ChatOpenAI]:
    """DeepSeek needs reasoning_content round-tripping; other gateways don't."""
    haystack = f"{base_url or ''} {model or ''}".lower()
    return DeepSeekChatOpenAI if "deepseek" in haystack else ChatOpenAI


@lru_cache
def get_llm(temperature: float = 0.2, streaming: bool = False) -> ChatOpenAI:
    settings = get_settings()
    if not has_primary_llm_key() and has_fallback_llm_key():
        return get_fallback_llm(temperature=temperature, streaming=streaming)
    return _client_class(settings.deepseek_base_url, settings.deepseek_model)(
        model=settings.deepseek_model,
        api_key=settings.deepseek_api_key,
        base_url=settings.deepseek_base_url,
        temperature=temperature,
        streaming=streaming,
        max_retries=2,
        timeout=60,
    )


@lru_cache
def get_fallback_llm(temperature: float = 0.2, streaming: bool = False) -> ChatOpenAI:
    settings = get_settings()
    model = settings.fallback_llm_model or settings.deepseek_model
    base_url = settings.fallback_llm_base_url or settings.deepseek_base_url
    return _client_class(base_url, model)(
        model=model,
        api_key=settings.fallback_llm_api_key or settings.deepseek_api_key,
        base_url=base_url,
        temperature=temperature,
        streaming=streaming,
        max_retries=2,
        timeout=60,
    )


def get_guard_llm() -> ChatOpenAI:
    """Guardrail LLM: lower temperature."""
    return get_llm(temperature=0.0)


def invoke_with_fallback(
    messages: list[BaseMessage],
    *,
    temperature: float = 0.2,
    tools: list[BaseTool] | None = None,
) -> AIMessage:
    """Invoke primary LLM and automatically fall back to secondary gateway on error."""
    candidates: list[ChatOpenAI] = []
    if has_primary_llm_key():
        candidates.append(get_llm(temperature=temperature))
    if has_fallback_llm_key():
        candidates.append(get_fallback_llm(temperature=temperature))

    last_err: Exception | None = None
    for idx, client in enumerate(candidates):
        try:
            runnable: Any = client.bind_tools(tools) if tools else client
            return runnable.invoke(messages)
        except Exception as e:
            last_err = e
            logger.warning("LLM candidate #%d failed: %s", idx + 1, e)

    if last_err is not None:
        raise last_err
    raise RuntimeError("No LLM configured")
