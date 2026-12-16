"""HITL pending & audit store backed strictly by PostgreSQL."""
from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from app.config import get_settings
from app.db import db_conn

logger = logging.getLogger("hospital-agent.hitl")


def _parse_iso(dt_val: Any) -> datetime | None:
    if isinstance(dt_val, datetime):
        return dt_val if dt_val.tzinfo else dt_val.replace(tzinfo=timezone.utc)
    if not dt_val:
        return None
    try:
        parsed = datetime.fromisoformat(str(dt_val).replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def _compute_sla(sla_deadline: Any) -> tuple[str, int, bool]:
    dt = _parse_iso(sla_deadline)
    if dt is None:
        dt = datetime.now(timezone.utc) + timedelta(minutes=get_settings().hitl_sla_minutes)
    remaining = int((dt - datetime.now(timezone.utc)).total_seconds())
    return dt.isoformat(), remaining, remaining <= 0


def _serialize_tools(tool_calls: list[Any] | None) -> list[dict[str, Any]]:
    serialized: list[dict[str, Any]] = []
    for tc in tool_calls or []:
        if hasattr(tc, "model_dump"):
            serialized.append(tc.model_dump(mode="json"))
        elif isinstance(tc, dict):
            serialized.append(tc)
    return serialized


def save_pending(
    token: str,
    session_id: str,
    message: str,
    draft_reply: str,
    agent_path: list[str] | None = None,
    risk_level: str = "high",
    tool_calls: list[Any] | None = None,
) -> None:
    from app.agents.pii import redact_pii, redact_value

    sla_minutes = max(1, int(get_settings().hitl_sla_minutes or 15))
    sla_dt = datetime.now(timezone.utc) + timedelta(minutes=sla_minutes)
    safe_message = redact_pii(message).redacted_text
    safe_draft = redact_pii(draft_reply).redacted_text
    serialized_tools = redact_value(_serialize_tools(tool_calls))

    try:
        with db_conn() as conn:
            conn.execute(
                """
                INSERT INTO hitl_pending (
                    token, session_id, message, draft_reply, agent_path,
                    risk_level, tool_calls, sla_deadline, status
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb, %s, 'pending')
                ON CONFLICT (token) DO UPDATE SET
                    session_id = EXCLUDED.session_id,
                    message = EXCLUDED.message,
                    draft_reply = EXCLUDED.draft_reply,
                    agent_path = EXCLUDED.agent_path,
                    risk_level = EXCLUDED.risk_level,
                    tool_calls = EXCLUDED.tool_calls,
                    sla_deadline = EXCLUDED.sla_deadline,
                    status = 'pending',
                    updated_at = NOW(),
                    resolved_at = NULL,
                    doctor_id = NULL,
                    note = NULL
                """,
                (
                    token,
                    session_id,
                    safe_message,
                    safe_draft,
                    agent_path or [],
                    risk_level,
                    json.dumps(serialized_tools, ensure_ascii=False),
                    sla_dt,
                ),
            )
    except Exception as e:
        logger.warning("HITL PostgreSQL save_pending failed: %s", e)


def pop_pending(token: str) -> dict[str, Any] | None:
    try:
        with db_conn() as conn:
            row = conn.execute(
                """
                SELECT token, session_id, message, draft_reply, agent_path,
                       risk_level, tool_calls, sla_deadline, created_at, status
                FROM hitl_pending
                WHERE token = %s AND status = 'pending'
                """,
                (token,),
            ).fetchone()
            if not row:
                return None
            sla_iso, remaining, breached = _compute_sla(row.get("sla_deadline"))
            return {
                "token": row["token"],
                "session_id": row["session_id"],
                "message": row["message"],
                "draft_reply": row["draft_reply"],
                "agent_path": row.get("agent_path") or [],
                "risk_level": row.get("risk_level") or "high",
                "tool_calls": row.get("tool_calls") or [],
                "sla_deadline": sla_iso,
                "sla_remaining_seconds": remaining,
                "sla_breached": breached,
                "created_at": str(row.get("created_at") or ""),
                "status": row["status"],
            }
    except Exception as e:
        logger.warning("HITL PostgreSQL pop_pending failed: %s", e)
        return None


def resolve(
    token: str,
    *,
    status: str,
    doctor_id: str,
    note: str | None,
    pending_snapshot: dict[str, Any] | None = None,
) -> None:
    try:
        with db_conn() as conn:
            conn.execute(
                """
                UPDATE hitl_pending
                SET status = %s,
                    doctor_id = %s,
                    note = %s,
                    resolved_at = NOW(),
                    updated_at = NOW()
                WHERE token = %s
                """,
                (status, doctor_id, note, token),
            )
    except Exception as e:
        logger.warning("HITL PostgreSQL resolve failed: %s", e)


def list_pending(limit: int = 50) -> list[dict[str, Any]]:
    try:
        with db_conn() as conn:
            rows = conn.execute(
                """
                SELECT token, session_id, message, draft_reply, agent_path,
                       risk_level, tool_calls, sla_deadline, created_at, status
                FROM hitl_pending
                WHERE status = 'pending'
                ORDER BY sla_deadline ASC, created_at DESC
                LIMIT %s
                """,
                (limit,),
            ).fetchall()
        results: list[dict[str, Any]] = []
        for row in rows or []:
            sla_iso, remaining, breached = _compute_sla(row.get("sla_deadline"))
            results.append(
                {
                    "token": row["token"],
                    "session_id": row["session_id"],
                    "message": row["message"],
                    "draft_reply": row["draft_reply"],
                    "agent_path": row.get("agent_path") or [],
                    "risk_level": row.get("risk_level") or "high",
                    "tool_calls": row.get("tool_calls") or [],
                    "sla_deadline": sla_iso,
                    "sla_remaining_seconds": remaining,
                    "sla_breached": breached,
                    "created_at": (
                        row["created_at"].isoformat()
                        if hasattr(row.get("created_at"), "isoformat")
                        else str(row.get("created_at") or "")
                    ),
                    "status": row["status"],
                }
            )
        return results
    except Exception as e:
        logger.warning("HITL PostgreSQL list_pending failed: %s", e)
        return []


def list_history(limit: int = 50) -> list[dict[str, Any]]:
    try:
        with db_conn() as conn:
            rows = conn.execute(
                """
                SELECT token, session_id, message, draft_reply, agent_path,
                       risk_level, tool_calls, status, doctor_id, note,
                       created_at, resolved_at
                FROM hitl_pending
                WHERE status <> 'pending'
                ORDER BY resolved_at DESC NULLS LAST, created_at DESC
                LIMIT %s
                """,
                (limit,),
            ).fetchall()
        return [
            {
                "token": row["token"],
                "session_id": row["session_id"],
                "message": row["message"],
                "draft_reply": row["draft_reply"],
                "agent_path": row.get("agent_path") or [],
                "risk_level": row.get("risk_level") or "high",
                "tool_calls": row.get("tool_calls") or [],
                "status": row["status"],
                "doctor_id": row.get("doctor_id"),
                "note": row.get("note"),
                "created_at": (
                    row["created_at"].isoformat()
                    if hasattr(row.get("created_at"), "isoformat")
                    else str(row.get("created_at") or "")
                ),
                "resolved_at": (
                    row["resolved_at"].isoformat()
                    if hasattr(row.get("resolved_at"), "isoformat")
                    else str(row.get("resolved_at") or "")
                ),
            }
            for row in (rows or [])
        ]
    except Exception as e:
        logger.warning("HITL PostgreSQL list_history failed: %s", e)
        return []
