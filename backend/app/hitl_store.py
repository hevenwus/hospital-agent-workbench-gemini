"""HITL pending store: PostgreSQL first, memory fallback."""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

logger = logging.getLogger("hospital-agent.hitl")

_memory: dict[str, dict[str, Any]] = {}


def save_pending(
    token: str,
    session_id: str,
    message: str,
    draft_reply: str,
    agent_path: list[str] | None = None,
    risk_level: str = "high",
) -> None:
    payload = {
        "session_id": session_id,
        "message": message,
        "draft_reply": draft_reply,
        "agent_path": agent_path or [],
        "risk_level": risk_level,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "status": "pending",
    }
    try:
        from app.db import db_conn

        with db_conn() as conn:
            conn.execute(
                """
                INSERT INTO hitl_pending (token, session_id, message, draft_reply, agent_path, risk_level, status)
                VALUES (%s, %s, %s, %s, %s, %s, 'pending')
                ON CONFLICT (token) DO UPDATE SET
                    session_id = EXCLUDED.session_id,
                    message = EXCLUDED.message,
                    draft_reply = EXCLUDED.draft_reply,
                    agent_path = EXCLUDED.agent_path,
                    risk_level = EXCLUDED.risk_level,
                    status = 'pending',
                    resolved_at = NULL,
                    doctor_id = NULL,
                    note = NULL
                """,
                (token, session_id, message, draft_reply, agent_path or [], risk_level),
            )
        return
    except Exception as e:
        logger.warning("HITL write failed, memory fallback: %s", e)
        _memory[token] = payload


def pop_pending(token: str) -> dict[str, Any] | None:
    try:
        from app.db import db_conn

        with db_conn() as conn:
            row = conn.execute(
                """
                SELECT token, session_id, message, draft_reply, agent_path, risk_level, created_at, status
                FROM hitl_pending
                WHERE token = %s AND status = 'pending'
                """,
                (token,),
            ).fetchone()
            if not row:
                return _memory.pop(token, None)
            return {
                "session_id": row["session_id"],
                "message": row["message"],
                "draft_reply": row["draft_reply"],
                "agent_path": row.get("agent_path") or [],
                "risk_level": row.get("risk_level") or "high",
                "created_at": str(row.get("created_at") or ""),
                "status": row["status"],
            }
    except Exception as e:
        logger.warning("HITL read failed, memory fallback: %s", e)
        return _memory.pop(token, None)


def resolve(
    token: str,
    *,
    status: str,
    doctor_id: str,
    note: str | None,
) -> None:
    try:
        from app.db import db_conn

        with db_conn() as conn:
            conn.execute(
                """
                UPDATE hitl_pending
                SET status = %s,
                    doctor_id = %s,
                    note = %s,
                    resolved_at = NOW()
                WHERE token = %s
                """,
                (status, doctor_id, note, token),
            )
    except Exception as e:
        logger.warning("HITL resolve failed: %s", e)
    _memory.pop(token, None)


def list_pending(limit: int = 50) -> list[dict[str, Any]]:
    try:
        from app.db import db_conn

        with db_conn() as conn:
            rows = conn.execute(
                """
                SELECT token, session_id, message, draft_reply, agent_path, risk_level, created_at, status
                FROM hitl_pending
                WHERE status = 'pending'
                ORDER BY created_at DESC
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
                "created_at": str(row.get("created_at") or ""),
                "status": row["status"],
            }
            for row in (rows or [])
        ]
    except Exception as e:
        logger.debug("HITL list_pending fallback to memory: %s", e)
        items = [{"token": tok, **val} for tok, val in _memory.items()]
        items.sort(key=lambda x: str(x.get("created_at") or ""), reverse=True)
        return items[:limit]
