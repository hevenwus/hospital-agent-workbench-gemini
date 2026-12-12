"""Embedding factory. Returns None when no API is configured."""
from __future__ import annotations

import logging
from functools import lru_cache
from typing import Any

logger = logging.getLogger("hospital-agent.embeddings")


@lru_cache
def get_embeddings() -> Any | None:
    from app.config import get_settings

    settings = get_settings()
    api_key = (settings.embedding_api_key or settings.deepseek_api_key or "").strip()
    base_url = (settings.embedding_base_url or "").strip() or None

    if not settings.embedding_api_key and not settings.embedding_base_url:
        logger.info("No EMBEDDING_* config; vector search off (keyword RAG still works)")
        return None

    try:
        from langchain_openai import OpenAIEmbeddings

        emb = OpenAIEmbeddings(
            model=settings.embedding_model,
            api_key=api_key,
            base_url=base_url,
            dimensions=settings.pgvector_dim
            if "text-embedding-3" in settings.embedding_model
            else None,
        )
        logger.info("Embeddings ready: model=%s", settings.embedding_model)
        return emb
    except Exception as e:
        logger.warning("Embeddings init failed: %s", e)
        return None
