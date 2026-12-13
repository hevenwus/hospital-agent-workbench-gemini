"""Execution & guardrail audit trace store: PostgreSQL audit_logs first, ring-buffer fallback (PII-redacted)."""
from __future__ import annotations

import json

from app.agents.pii import redact_pii, redact_value
from app.db import list_audit_logs, save_audit_log
from app.models.schemas import TraceRecord

_traces: list[TraceRecord] = []


def sanitize_trace_record(record: TraceRecord) -> TraceRecord:
    safe_tools = [
        tc.model_copy(
            update={
                "args": redact_value(tc.args),
                "result": redact_pii(tc.result).redacted_text
                if tc.result
                else None,
            }
        )
        for tc in record.tool_calls
    ]
    safe_steps = [
        step.model_copy(
            update={
                "detail": redact_pii(step.detail).redacted_text,
                "input_summary": redact_pii(step.input_summary).redacted_text
                if step.input_summary
                else None,
                "output_summary": redact_pii(step.output_summary).redacted_text
                if step.output_summary
                else None,
                "state_diff": redact_value(step.state_diff),
            }
        )
        for step in record.steps
    ]
    return record.model_copy(
        update={
            "user_message": redact_pii(record.user_message).redacted_text,
            "routing_reason": redact_pii(record.routing_reason).redacted_text
            if record.routing_reason
            else None,
            "handoff_summary": redact_value(record.handoff_summary),
            "tool_calls": safe_tools,
            "steps": safe_steps,
        }
    )


def add_trace(record: TraceRecord) -> None:
    safe_record = sanitize_trace_record(record)
    _traces.insert(0, safe_record)
    if len(_traces) > 500:
        del _traces[500:]
    save_audit_log(safe_record.model_dump(mode="json"))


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


def list_traces_filtered(
    limit: int = 500,
    agent: str | None = None,
    query: str | None = None,
    session_id: str | None = None,
) -> list[TraceRecord]:
    rows = [sanitize_trace_record(r) for r in list_traces(limit=limit)]
    q_lower = (query or "").strip().lower()
    filtered: list[TraceRecord] = []
    for rec in rows:
        if session_id and rec.session_id != session_id:
            continue
        if agent and agent != "all":
            if agent not in rec.agent_path and not any(s.node == agent for s in rec.steps):
                continue
        if q_lower:
            haystack = " ".join(
                [
                    rec.trace_id,
                    rec.session_id,
                    rec.user_message,
                    rec.routing_reason or "",
                    rec.risk_level.value,
                    json.dumps(rec.handoff_summary, ensure_ascii=False),
                    " ".join(
                        f"{tc.name} {json.dumps(tc.args, ensure_ascii=False)} {tc.result or ''}"
                        for tc in rec.tool_calls
                    ),
                    " ".join(
                        f"{s.node} {s.detail} {s.input_summary or ''} {s.output_summary or ''} {json.dumps(s.state_diff, ensure_ascii=False)}"
                        for s in rec.steps
                    ),
                ]
            ).lower()
            if q_lower not in haystack:
                continue
        filtered.append(rec)
    return filtered
