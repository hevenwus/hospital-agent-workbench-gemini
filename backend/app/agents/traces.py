"""Execution & guardrail audit trace store: PostgreSQL audit_logs first, ring-buffer fallback."""
from __future__ import annotations

from app.db import list_audit_logs, save_audit_log
from app.models.schemas import TraceRecord

_traces: list[TraceRecord] = []


def add_trace(record: TraceRecord) -> None:
    _traces.insert(0, record)
    if len(_traces) > 50:
        del _traces[50:]
    save_audit_log(record.model_dump(mode="json"))


def list_traces(limit: int = 20) -> list[TraceRecord]:
    db_rows = list_audit_logs(limit=limit)
    if db_rows:
        parsed: list[TraceRecord] = []
        for row in db_rows:
            try:
                parsed.append(TraceRecord(**row))
            except Exception:
                continue
        if parsed:
            return parsed
    return _traces[:limit]
