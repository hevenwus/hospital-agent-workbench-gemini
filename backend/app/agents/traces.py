"""In-memory execution trace buffer for Day 6 observability endpoint."""
from __future__ import annotations

from app.models.schemas import TraceRecord

_traces: list[TraceRecord] = []


def add_trace(record: TraceRecord) -> None:
    _traces.insert(0, record)
    if len(_traces) > 50:
        del _traces[50:]


def list_traces(limit: int = 20) -> list[TraceRecord]:
    return _traces[:limit]
