"""Initialize PostgreSQL tables (hitl_pending, medical_docs) and LangGraph checkpointer."""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dotenv import load_dotenv

load_dotenv()

from app.agents.checkpointer import get_checkpointer, get_checkpointer_backend  # noqa: E402
from app.db import init_schema  # noqa: E402


def main() -> None:
    ok = init_schema()
    print(f"Schema init: {'ok' if ok else 'skipped/failed'}")
    get_checkpointer()
    print(f"Checkpointer backend: {get_checkpointer_backend()}")


if __name__ == "__main__":
    main()
