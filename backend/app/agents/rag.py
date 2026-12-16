"""Medical knowledge Hybrid RAG: pgvector HNSW + PostgreSQL keyword GIN, with JSON fallback."""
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


def _expand_query_terms(query: str) -> list[str]:
    q = query.lower().strip()
    terms: list[str] = [t for t in q.split() if t]
    for en_key, zh_list in _SYNONYM_MAP.items():
        if en_key in q:
            terms.extend(zh_list)
        if any(z.lower() in q for z in zh_list):
            terms.append(en_key)
            terms.extend(zh_list)
    if q and q not in terms:
        terms.append(q)
    # Deduplicate preserving order
    seen: set[str] = set()
    unique: list[str] = []
    for t in terms:
        tl = t.lower()
        if tl not in seen:
            seen.add(tl)
            unique.append(t)
    return unique


class KeywordKnowledgeStore:
    def __init__(self) -> None:
        self._docs: list[dict[str, Any]] = []
        self._load()

    def _load(self) -> None:
        try:
            from app.db import list_medical_docs_db

            db_docs = list_medical_docs_db()
            if db_docs:
                self._docs = db_docs
                return
        except Exception as e:
            logger.debug("medical_docs DB load skip: %s", e)

        path = _resolve_knowledge_path()
        if not path:
            self._docs = []
            return
        with open(path, encoding="utf-8") as f:
            self._docs = json.load(f)

    def count(self) -> int:
        if not self._docs:
            self._load()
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
                        "source": doc.get("source") or "院内临床知识库",
                        "version": doc.get("version") or "2026.1",
                        "score": score,
                        "rag_backend": "keyword",
                    },
                )
            )
        return results


class PgvectorKnowledgeStore:
    """Hybrid search combining pgvector cosine similarity + PostgreSQL keyword/GIN matching."""

    def search(self, query: str, top_k: int = 3) -> list[Document]:
        from app.db import db_conn

        merged: dict[str, dict[str, Any]] = {}
        terms = _expand_query_terms(query)
        has_vector = False

        # 1. Semantic vector search (pgvector HNSW cosine distance)
        try:
            from app.agents.embeddings import get_embeddings

            emb = get_embeddings()
            if emb is not None:
                vector = emb.embed_query(query)
                vec_literal = "[" + ",".join(str(float(x)) for x in vector) + "]"
                with db_conn() as conn:
                    vec_rows = conn.execute(
                        """
                        SELECT id, content, category, keywords, source, version,
                               1 - (embedding <=> %s::vector) AS vec_score
                        FROM medical_docs
                        WHERE embedding IS NOT NULL
                        ORDER BY embedding <=> %s::vector
                        LIMIT %s
                        """,
                        (vec_literal, vec_literal, max(top_k * 2, 6)),
                    ).fetchall()
                for rank, row in enumerate(vec_rows or []):
                    vec_score = float(row.get("vec_score") or 0.0)
                    if vec_score < 0.30:
                        continue
                    has_vector = True
                    doc_id = row["id"]
                    rrf = 1.0 / (60.0 + rank + 1)
                    merged[doc_id] = {
                        "row": row,
                        "score": vec_score * 0.7 + rrf * 10.0,
                    }
        except Exception as e:
            logger.debug("pgvector search skip: %s", e)

        # 2. PostgreSQL keyword / GIN lexical search (supports unspaced Chinese queries)
        try:
            with db_conn() as conn:
                kw_rows = conn.execute(
                    """
                    SELECT id, content, category, keywords, source, version
                    FROM medical_docs
                    WHERE content ILIKE ANY(%s)
                       OR category ILIKE ANY(%s)
                       OR keywords && %s::text[]
                       OR EXISTS (
                            SELECT 1 FROM unnest(keywords) kw
                            WHERE %s ILIKE '%%' || kw || '%%'
                       )
                    LIMIT %s
                    """,
                    (
                        [f"%{t}%" for t in terms],
                        [f"%{t}%" for t in terms],
                        [t.lower() for t in terms] + terms,
                        query,
                        max(top_k * 3, 10),
                    ),
                ).fetchall()

            q_low = query.lower()
            kw_scored: list[tuple[float, dict[str, Any]]] = []
            for row in kw_rows or []:
                kw_score = 0.0
                content_low = (row.get("content") or "").lower()
                for kw in row.get("keywords") or []:
                    kw_l = str(kw).lower()
                    if kw_l in q_low:
                        kw_score += 2.0
                    for syn in _SYNONYM_MAP.get(kw_l, []):
                        if syn.lower() in q_low:
                            kw_score += 2.0
                for t in terms:
                    if t.lower() in content_low:
                        kw_score += 0.5
                if kw_score == 0.0:
                    kw_score = 0.2
                kw_scored.append((kw_score, row))

            kw_scored.sort(key=lambda x: x[0], reverse=True)
            for rank, (kw_score, row) in enumerate(kw_scored):
                doc_id = row["id"]
                rrf = 1.0 / (60.0 + rank + 1)
                norm_kw = min(kw_score / 6.0, 1.0) * 0.3 + rrf * 10.0
                if doc_id in merged:
                    merged[doc_id]["score"] += norm_kw
                else:
                    merged[doc_id] = {"row": row, "score": norm_kw}
        except Exception as e:
            logger.warning("Postgres keyword search failed: %s", e)

        if not merged:
            return []

        ranked = sorted(merged.values(), key=lambda x: x["score"], reverse=True)[:top_k]
        backend_label = "pgvector-hybrid" if has_vector else "postgres-keyword"
        return [
            Document(
                page_content=item["row"]["content"],
                metadata={
                    "id": item["row"]["id"],
                    "category": item["row"].get("category"),
                    "source": item["row"].get("source") or "院内临床知识库",
                    "version": item["row"].get("version") or "2026.1",
                    "score": round(float(item["score"]), 4),
                    "rag_backend": backend_label,
                },
            )
            for item in ranked
        ]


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
                    self._backend = docs[0].metadata.get("rag_backend", "postgres")
                    return docs
            except Exception as e:
                logger.warning("pg RAG failed, keyword fallback: %s", e)

        self._backend = "keyword"
        return self._keyword.search(query, top_k=top_k)

    def as_context(self, query: str, top_k: int = 3) -> str:
        docs = self.search(query, top_k=top_k)
        if not docs:
            return "（知识库暂无直接匹配条目，请谨慎回答并建议就医）"
        lines: list[str] = []
        for d in docs:
            doc_id = d.metadata.get("id", "doc")
            source = d.metadata.get("source") or "院内临床知识库"
            version = d.metadata.get("version") or "2026.1"
            lines.append(f"- [{doc_id} | {source} v{version}] {d.page_content}")
        return "\n".join(lines)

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
