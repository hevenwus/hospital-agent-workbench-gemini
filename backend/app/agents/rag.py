"""Medical knowledge RAG: pgvector first, bilingual keyword + synonym fallback."""
from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from langchain_core.documents import Document

from app.config import get_settings

logger = logging.getLogger("hospital-agent.rag")

_REPO_ROOT = Path(__file__).resolve().parents[3]
_KNOWLEDGE_CANDIDATES = [
    _REPO_ROOT / "knowledge" / "medical_docs.json",
    Path(__file__).resolve().parents[2] / "knowledge" / "medical_docs.json",
]

_SYNONYM_MAP: dict[str, list[str]] = {
    "aspirin": ["阿司匹林"],
    "warfarin": ["华法林"],
    "ibuprofen": ["布洛芬"],
    "metformin": ["二甲双胍"],
    "cephalosporin": ["头孢"],
    "headache": ["头痛", "头疼"],
    "fever": ["发烧", "低烧", "发热"],
    "appointment": ["预约", "挂号", "号源"],
    "schedule": ["出诊", "排班", "坐诊"],
    "insurance": ["医保", "保险", "报销"],
    "prescription": ["处方", "开药"],
}


def _resolve_knowledge_path() -> Path | None:
    for p in _KNOWLEDGE_CANDIDATES:
        if p.exists():
            return p
    return None


class KeywordKnowledgeStore:
    def __init__(self) -> None:
        self._docs: list[dict[str, Any]] = []
        self._load()

    def _load(self) -> None:
        path = _resolve_knowledge_path()
        if not path:
            self._docs = []
            return
        with open(path, encoding="utf-8") as f:
            self._docs = json.load(f)

    def count(self) -> int:
        return len(self._docs)

    def search(self, query: str, top_k: int = 3) -> list[Document]:
        query_lower = query.lower()
        scored: list[tuple[float, dict[str, Any]]] = []
        for doc in self._docs:
            score = 0.0
            content = doc.get("content", "")
            keywords = doc.get("keywords", [])
            for kw in keywords:
                kw_low = str(kw).lower()
                if kw_low in query_lower:
                    score += 2.0
                for syn in _SYNONYM_MAP.get(kw_low, []):
                    if syn.lower() in query_lower:
                        score += 2.0
            for token in query_lower.split():
                if token and token in content.lower():
                    score += 0.5
            if score > 0:
                scored.append((score, doc))
        scored.sort(key=lambda x: x[0], reverse=True)
        results: list[Document] = []
        for score, doc in scored[:top_k]:
            results.append(
                Document(
                    page_content=doc["content"],
                    metadata={
                        "id": doc.get("id"),
                        "category": doc.get("category"),
                        "score": score,
                        "source": "keyword",
                    },
                )
            )
        return results


class PgvectorKnowledgeStore:
    def search(self, query: str, top_k: int = 3) -> list[Document]:
        from app.db import db_conn

        docs: list[Document] = []
        try:
            from app.agents.embeddings import get_embeddings

            emb = get_embeddings()
            if emb is not None:
                vector = emb.embed_query(query)
                vec_literal = "[" + ",".join(str(float(x)) for x in vector) + "]"
                with db_conn() as conn:
                    rows = conn.execute(
                        """
                        SELECT id, content, category, keywords,
                               1 - (embedding <=> %s::vector) AS score
                        FROM medical_docs
                        WHERE embedding IS NOT NULL
                        ORDER BY embedding <=> %s::vector
                        LIMIT %s
                        """,
                        (vec_literal, vec_literal, top_k),
                    ).fetchall()
                for row in rows or []:
                    docs.append(
                        Document(
                            page_content=row["content"],
                            metadata={
                                "id": row["id"],
                                "category": row.get("category"),
                                "score": float(row.get("score") or 0),
                                "source": "pgvector",
                            },
                        )
                    )
                if docs:
                    return docs
        except Exception as e:
            logger.debug("pgvector search skip: %s", e)

        try:
            with db_conn() as conn:
                rows = conn.execute(
                    """
                    SELECT id, content, category, keywords
                    FROM medical_docs
                    WHERE content ILIKE %s
                       OR category ILIKE %s
                       OR EXISTS (
                            SELECT 1 FROM unnest(keywords) kw WHERE kw ILIKE %s
                       )
                    LIMIT %s
                    """,
                    (f"%{query}%", f"%{query}%", f"%{query}%", top_k * 3),
                ).fetchall()
            q = query.lower()
            ranked: list[tuple[float, dict[str, Any]]] = []
            for row in rows or []:
                score = 0.0
                content = (row.get("content") or "").lower()
                for kw in row.get("keywords") or []:
                    if str(kw).lower() in q:
                        score += 2.0
                for token in q.split():
                    if token and token in content:
                        score += 0.5
                if score == 0 and row:
                    score = 0.1
                ranked.append((score, row))
            ranked.sort(key=lambda x: x[0], reverse=True)
            for score, row in ranked[:top_k]:
                docs.append(
                    Document(
                        page_content=row["content"],
                        metadata={
                            "id": row["id"],
                            "category": row.get("category"),
                            "score": score,
                            "source": "postgres-keyword",
                        },
                    )
                )
        except Exception as e:
            logger.warning("Postgres keyword search failed: %s", e)

        return docs


class MedicalKnowledgeStore:
    def __init__(self) -> None:
        self._keyword = KeywordKnowledgeStore()
        self._pg = PgvectorKnowledgeStore()
        self._backend = "keyword"

    def search(self, query: str, top_k: int = 3) -> list[Document]:
        settings = get_settings()
        if settings.use_pgvector_rag and settings.postgres_ready:
            try:
                docs = self._pg.search(query, top_k=top_k)
                if docs:
                    self._backend = docs[0].metadata.get("source", "postgres")
                    return docs
            except Exception as e:
                logger.warning("pg RAG failed, keyword fallback: %s", e)

        self._backend = "keyword"
        return self._keyword.search(query, top_k=top_k)

    def as_context(self, query: str, top_k: int = 3) -> str:
        docs = self.search(query, top_k=top_k)
        if not docs:
            return "（知识库暂无直接匹配条目，请谨慎回答并建议就医）"
        return "\n".join(
            f"- [{d.metadata.get('id', 'doc')}] {d.page_content}" for d in docs
        )

    @property
    def backend(self) -> str:
        return self._backend

    @property
    def doc_count(self) -> int:
        return self._keyword.count()


_store: MedicalKnowledgeStore | None = None


def get_knowledge_store() -> MedicalKnowledgeStore:
    global _store
    if _store is None:
        _store = MedicalKnowledgeStore()
    return _store
