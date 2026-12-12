"""Initialize PostgreSQL 18 schema via sql/001_init_schema.sql and LangGraph PostgresSaver."""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dotenv import load_dotenv

load_dotenv()

from app.agents.checkpointer import get_checkpointer, get_checkpointer_backend  # noqa: E402
from app.db import close_pool, init_schema, run_seed_sql  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser(description="Initialize PostgreSQL 18 + pgvector schema")
    parser.add_argument(
        "--with-seed",
        action="store_true",
        help="Also run sql/002_seed_medical_docs.sql after schema init",
    )
    args = parser.parse_args()

    ok = init_schema()
    print(f"Schema init (sql/001_init_schema.sql): {'ok' if ok else 'skipped/failed'}")
    if ok and args.with_seed:
        seeded = run_seed_sql()
        print(f"SQL seed (sql/002_seed_medical_docs.sql): {'ok' if seeded else 'skipped/failed'}")
    get_checkpointer()
    print(f"Checkpointer backend: {get_checkpointer_backend()}")
    close_pool()


if __name__ == "__main__":
    main()
