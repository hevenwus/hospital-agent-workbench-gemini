"""Unified LLM factory. Course convention: DeepSeek via langchain-openai."""
from functools import lru_cache

from langchain_openai import ChatOpenAI

from app.config import get_settings


def has_llm_key() -> bool:
    return get_settings().llm_configured


@lru_cache
def get_llm(temperature: float = 0.2, streaming: bool = False) -> ChatOpenAI:
    settings = get_settings()
    return ChatOpenAI(
        model=settings.deepseek_model,
        api_key=settings.deepseek_api_key,
        base_url=settings.deepseek_base_url,
        temperature=temperature,
        streaming=streaming,
        max_retries=3,
        timeout=60,
    )


def get_guard_llm() -> ChatOpenAI:
    """Guardrail LLM: lower temperature."""
    return get_llm(temperature=0.0)
