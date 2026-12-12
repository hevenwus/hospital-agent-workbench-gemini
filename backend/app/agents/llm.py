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


def has_llm_key() -> bool:
    return get_settings().llm_configured


def has_primary_llm_key() -> bool:
    s = get_settings()
    return bool(s.deepseek_api_key and s.deepseek_api_key.strip())


def has_fallback_llm_key() -> bool:
    return get_settings().fallback_llm_configured


@lru_cache
def get_llm(temperature: float = 0.2, streaming: bool = False) -> ChatOpenAI:
    settings = get_settings()
    if not has_primary_llm_key() and has_fallback_llm_key():
        return get_fallback_llm(temperature=temperature, streaming=streaming)
    return ChatOpenAI(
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
    return ChatOpenAI(
        model=settings.fallback_llm_model or settings.deepseek_model,
        api_key=settings.fallback_llm_api_key or settings.deepseek_api_key,
        base_url=settings.fallback_llm_base_url or settings.deepseek_base_url,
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
