"""Seed knowledge/medical_docs.json into PostgreSQL medical_docs table with source, version, and embeddings."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dotenv import load_dotenv

load_dotenv()

from app.agents.embeddings import get_embeddings  # noqa: E402
from app.db import close_pool, db_conn, init_schema  # noqa: E402


def main() -> None:
    knowledge_path = Path(__file__).resolve().parents[2] / "knowledge" / "medical_docs.json"
    docs = json.loads(knowledge_path.read_text(encoding="utf-8"))
    if not init_schema():
        print("PostgreSQL unavailable; skipping DB seed (keyword RAG reads JSON directly).")
        close_pool()
        return

    emb = get_embeddings()
    try:
        with db_conn() as conn:
            for doc in docs:
                vec_literal = None
                if emb is not None:
                    vec = emb.embed_query(doc["content"])
                    vec_literal = "[" + ",".join(str(float(x)) for x in vec) + "]"
                conn.execute(
                    """
                    INSERT INTO medical_docs (id, content, category, keywords, source, version, embedding)
                    VALUES (%s, %s, %s, %s, %s, %s, %s::vector)
                    ON CONFLICT (id) DO UPDATE SET
                        content = EXCLUDED.content,
                        category = EXCLUDED.category,
                        keywords = EXCLUDED.keywords,
                        source = EXCLUDED.source,
                        version = EXCLUDED.version,
                        embedding = COALESCE(EXCLUDED.embedding, medical_docs.embedding),
                        updated_at = NOW()
                    """,
                    (
                        doc["id"],
                        doc["content"],
                        doc.get("category") or "general",
                        doc.get("keywords") or [],
                        doc.get("source") or "院内临床知识库",
                        doc.get("version") or "2026.1",
                        vec_literal,
                    ),
                )
    finally:
        close_pool()
    print(f"Seeded {len(docs)} medical knowledge docs (with source/version) into PostgreSQL.")


if __name__ == "__main__":
    main()
