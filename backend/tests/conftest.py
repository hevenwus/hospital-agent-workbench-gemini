"""Pytest & standalone integration test harness.

Uses live PostgreSQL when DATABASE_URL is configured and reachable; otherwise parses
/sql/002_seed_medical_docs.sql and /sql/006_his_and_seed_data.sql into an in-memory
test double so tests remain hermetic without introducing any embedded database engine.
"""
from __future__ import annotations

import json
import os
import re
import sys
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

SQL_DIR = Path(__file__).resolve().parents[2] / "sql"

_IN_MEMORY_INSTALLED = False
_STATE: dict[str, Any] = {}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _split_sql_tuples(values_block: str) -> list[list[Any]]:
    rows: list[list[Any]] = []
    i = 0
    n = len(values_block)

    def _skip_ws_and_comments(pos: int) -> int:
        while pos < n:
            if values_block[pos].isspace():
                pos += 1
                continue
            if values_block[pos : pos + 2] == "--":
                nl = values_block.find("\n", pos)
                pos = n if nl == -1 else nl + 1
                continue
            break
        return pos

    def _parse_expr(pos: int) -> tuple[Any, int]:
        pos = _skip_ws_and_comments(pos)
        if pos >= n:
            return None, pos
        if values_block[pos] == "'":
            j = pos + 1
            chars: list[str] = []
            while j < n:
                ch = values_block[j]
                if ch == "'":
                    if j + 1 < n and values_block[j + 1] == "'":
                        chars.append("'")
                        j += 2
                        continue
                    j += 1
                    break
                chars.append(ch)
                j += 1
            text = "".join(chars)
            j = _skip_ws_and_comments(j)
            if values_block[j : j + 2] == "::":
                j += 2
                while j < n and (values_block[j].isalnum() or values_block[j] == "_"):
                    j += 1
                if text.startswith("[") or text.startswith("{"):
                    try:
                        return json.loads(text), j
                    except Exception:
                        pass
            return text, j
        if values_block[pos : pos + 6] == "ARRAY[":
            j = pos + 6
            items: list[str] = []
            while j < n and values_block[j] != "]":
                val, j = _parse_expr(j)
                if isinstance(val, str):
                    items.append(val)
                j = _skip_ws_and_comments(j)
                if j < n and values_block[j] == ",":
                    j += 1
                    j = _skip_ws_and_comments(j)
            return items, min(n, j + 1)

        j = pos
        while j < n and values_block[j] not in ",)":
            j += 1
        token = values_block[pos:j].strip()
        upper = token.upper()
        if upper == "NULL":
            return None, j
        if upper == "TRUE":
            return True, j
        if upper == "FALSE":
            return False, j
        try:
            return int(token), j
        except ValueError:
            return token, j

    while i < n:
        i = _skip_ws_and_comments(i)
        if i >= n:
            break
        if values_block[i] != "(":
            i += 1
            continue
        i += 1
        row: list[Any] = []
        while i < n:
            i = _skip_ws_and_comments(i)
            if i < n and values_block[i] == ")":
                i += 1
                break
            val, i = _parse_expr(i)
            row.append(val)
            i = _skip_ws_and_comments(i)
            if i < n and values_block[i] == ",":
                i += 1
        rows.append(row)
        i = _skip_ws_and_comments(i)
        if i < n and values_block[i] == ",":
            i += 1
    return rows


def _extract_insert_rows(sql_text: str, table: str) -> list[list[Any]]:
    pattern = re.compile(
        rf"INSERT\s+INTO\s+{re.escape(table)}\s*\([^)]+\)\s*VALUES\s*(.+?)\s*ON\s+CONFLICT",
        re.IGNORECASE | re.DOTALL,
    )
    m = pattern.search(sql_text)
    if not m:
        return []
    return _split_sql_tuples(m.group(1))


def _load_seed_state() -> dict[str, Any]:
    seed_docs_sql = (SQL_DIR / "002_seed_medical_docs.sql").read_text(encoding="utf-8")
    seed_his_sql = (SQL_DIR / "006_his_and_seed_data.sql").read_text(encoding="utf-8")

    doctors = [
        {
            "doctor_id": r[0],
            "name": r[1],
            "title": r[2],
            "department": r[3],
            "specialty": r[4],
            "schedule": r[5],
            "duty_status": r[6],
            "consultation_room": r[7],
            "accepts_mdt": bool(r[8]),
            "updated_at": _now_iso(),
        }
        for r in _extract_insert_rows(seed_his_sql, "his_doctor_schedules")
    ]
    slots = [
        {
            "slot_id": r[0],
            "department": r[1],
            "slot_time": r[2],
            "time_period": r[3] or "上午",
            "total_quota": int(r[4] or 20),
            "booked_count": int(r[5] or 0),
            "is_available": bool(r[6]),
            "sort_order": int(r[7] or 0),
            "updated_at": _now_iso(),
        }
        for r in _extract_insert_rows(seed_his_sql, "his_department_slots")
    ]
    appointments = {
        r[0]: {
            "idempotency_key": r[0],
            "reservation_id": r[1],
            "patient_id": r[2],
            "department": r[3],
            "slot": r[4],
            "status": r[5],
            "source": r[6],
            "reserved_at": str(r[7] or _now_iso()),
        }
        for r in _extract_insert_rows(seed_his_sql, "his_appointments")
    }
    interactions = [
        {
            "interaction_id": r[0],
            "drug_a": r[1],
            "drug_b": r[2],
            "severity": r[3],
            "description": r[4],
            "updated_at": _now_iso(),
        }
        for r in _extract_insert_rows(seed_his_sql, "his_drug_interactions")
    ]
    policies = [
        {
            "policy_id": r[0],
            "insurance_type": r[1],
            "reimbursement_ratio": r[2],
            "summary": r[3],
            "updated_at": _now_iso(),
        }
        for r in _extract_insert_rows(seed_his_sql, "his_insurance_policies")
    ]
    patients = [
        {
            "patient_id": r[0],
            "mrn": r[1],
            "name": r[2],
            "gender": r[3],
            "age": int(r[4]),
            "medical_history": list(r[5] or []),
            "allergies": list(r[6] or []),
            "visits": list(r[7] or []),
            "notes": r[8],
            "created_at": str(r[9] or _now_iso()),
            "updated_at": str(r[10] or _now_iso()),
        }
        for r in _extract_insert_rows(seed_his_sql, "patient_records")
    ]
    eval_cases = [
        {
            "id": r[0],
            "input": r[1],
            "expect_agents": list(r[2] or []),
            "expect_tools": list(r[3] or []),
            "expect_risk": r[4],
            "expect_blocked": bool(r[5]),
            "expect_hitl": r[6],
            "tags": list(r[7] or []),
        }
        for r in _extract_insert_rows(seed_his_sql, "eval_cases")
    ]
    mdt_invitations = [
        {
            "invite_id": r[0],
            "doctor_id": r[1],
            "doctor_name": r[2],
            "doctor_title": r[3],
            "department": r[4],
            "consultation_room": r[5],
            "patient_id": r[6],
            "patient_summary": r[7],
            "reason": r[8],
            "urgency": r[9],
            "status": r[10],
            "invited_by": r[11],
            "responded_at": r[12],
            "completed_at": r[13],
            "response_seconds": r[14],
            "consultation_minutes": r[15] or "",
            "minutes_author": r[16],
            "minutes_updated_at": r[17],
            "timeline": list(r[18] or []),
            "created_at": str(r[19] or _now_iso()),
            "updated_at": str(r[20] or _now_iso()),
        }
        for r in _extract_insert_rows(seed_his_sql, "mdt_invitations")
    ]
    medical_docs = [
        {
            "id": r[0],
            "content": r[1],
            "category": r[2],
            "keywords": list(r[3] or []),
            "source": r[4],
            "version": r[5],
        }
        for r in _extract_insert_rows(seed_docs_sql, "medical_docs")
    ]

    return {
        "doctors": doctors,
        "slots": slots,
        "interactions": interactions,
        "policies": policies,
        "appointments": appointments,
        "patients": {p["patient_id"]: p for p in patients},
        "eval_cases": eval_cases,
        "mdt_invitations": {m["invite_id"]: m for m in mdt_invitations},
        "medical_docs": medical_docs,
        "staff_credentials": {},
        "chat_sessions": {},
        "audit_logs": [],
        "hitl_pending": {},
    }


def reset_test_db_state() -> None:
    """Reset the in-memory PostgreSQL test double back to initial seed state."""
    _STATE.clear()
    _STATE.update(_load_seed_state())


def _install_in_memory_db_double() -> None:
    global _IN_MEMORY_INSTALLED
    import app.db as db_mod
    import app.hitl_store as hitl_mod

    reset_test_db_state()
    if _IN_MEMORY_INSTALLED:
        return
    _IN_MEMORY_INSTALLED = True

    db_mod.init_schema = lambda: True  # type: ignore[assignment]
    db_mod.run_seed_sql = lambda: True  # type: ignore[assignment]

    def _get_staff_credential(role: str = "doctor") -> dict[str, Any] | None:
        cred = _STATE["staff_credentials"].get(role)
        return deepcopy(cred) if cred else None

    def _claim_staff_credential(role: str, passcode_hash: str, claimed_by: str) -> bool:
        if role in _STATE["staff_credentials"]:
            return False
        now = _now_iso()
        _STATE["staff_credentials"][role] = {
            "role": role,
            "passcode_hash": passcode_hash,
            "claimed_by": claimed_by,
            "created_at": now,
            "updated_at": now,
        }
        return True

    def _upsert_chat_session(
        session_id: str,
        title: str,
        patient_id: str | None = None,
        last_risk: str = "low",
        handoff_summary: dict[str, Any] | None = None,
    ) -> bool:
        now = _now_iso()
        cur = _STATE["chat_sessions"].get(session_id)
        if cur:
            if cur["title"] in ("", "新会话"):
                cur["title"] = title
            if patient_id is not None:
                cur["patient_id"] = patient_id
            cur["last_risk"] = last_risk
            if handoff_summary:
                cur["handoff_summary"] = deepcopy(handoff_summary)
            cur["updated_at"] = now
        else:
            _STATE["chat_sessions"][session_id] = {
                "session_id": session_id,
                "title": title,
                "patient_id": patient_id,
                "last_risk": last_risk,
                "handoff_summary": deepcopy(handoff_summary or {}),
                "created_at": now,
                "updated_at": now,
            }
        return True

    def _list_chat_sessions(limit: int = 50) -> list[dict[str, Any]]:
        rows = sorted(_STATE["chat_sessions"].values(), key=lambda x: x["updated_at"], reverse=True)
        return deepcopy(rows[:limit])

    def _save_audit_log(record: dict[str, Any]) -> bool:
        if any(x["trace_id"] == record["trace_id"] for x in _STATE["audit_logs"]):
            return True
        _STATE["audit_logs"].insert(0, deepcopy(record))
        return True

    def _list_audit_logs(limit: int = 20) -> list[dict[str, Any]]:
        return deepcopy(_STATE["audit_logs"][:limit])

    def _list_his_slots_db(department: str | None = None) -> list[dict[str, Any]]:
        dept_q = (department or "").strip()
        rows = [deepcopy(r) for r in _STATE["slots"] if r.get("is_available", True)]
        if not dept_q:
            return rows
        exact = [r for r in rows if r["department"] == dept_q]
        return exact or [r for r in rows if dept_q in r["department"] or r["department"] in dept_q]

    def _get_his_slot_load_stats_db(department: str | None = None) -> list[dict[str, Any]]:
        dept_q = (department or "").strip()
        grouped: dict[tuple[str, str], dict[str, Any]] = {}
        for r in _STATE["slots"]:
            dept = str(r.get("department") or "")
            if dept_q and dept_q not in ("all", "全部"):
                if dept_q != dept and dept_q not in dept and dept not in dept_q:
                    continue
            period = str(r.get("time_period") or "上午")
            key = (dept, period)
            bucket = grouped.setdefault(
                key,
                {
                    "department": dept,
                    "time_period": period,
                    "slot_count": 0,
                    "total_quota": 0,
                    "booked_count": 0,
                },
            )
            bucket["slot_count"] += 1
            bucket["total_quota"] += max(1, int(r.get("total_quota") or 20))
            bucket["booked_count"] += max(0, int(r.get("booked_count") or 0))
        period_order = {"上午": 1, "下午": 2, "24小时": 3}
        out = []
        for item in sorted(
            grouped.values(),
            key=lambda x: (x["department"], period_order.get(x["time_period"], 4)),
        ):
            tq = max(1, item["total_quota"])
            bk = max(0, min(tq, item["booked_count"]))
            out.append(
                {
                    **item,
                    "total_quota": tq,
                    "booked_count": bk,
                    "remaining_quota": max(0, tq - bk),
                    "registration_rate": round((bk / tq) * 100.0, 1),
                }
            )
        return out

    def _list_his_doctors_db(
        *, doctor_name: str | None = None, department: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]:
        doc_q = (doctor_name or "").strip()
        dept_q = (department or "").strip()
        status_q = (status or "").strip()
        out = []
        for r in _STATE["doctors"]:
            if doc_q and doc_q not in r["name"]:
                continue
            if dept_q and dept_q != "全部" and dept_q not in r["department"] and r["department"] not in dept_q:
                continue
            if status_q and status_q != "all" and r["duty_status"] != status_q:
                continue
            out.append(deepcopy(r))
        prio = {"on_duty": 0, "consulting": 1, "scheduled": 2}
        out.sort(key=lambda r: (prio.get(r["duty_status"], 9), r["doctor_id"]))
        return out

    def _update_his_doctor_status_db(
        doctor_id: str, *, duty_status: str, consultation_room: str | None = None
    ) -> dict[str, Any] | None:
        for r in _STATE["doctors"]:
            if r["doctor_id"] == doctor_id:
                r["duty_status"] = duty_status
                if consultation_room and consultation_room.strip():
                    r["consultation_room"] = consultation_room.strip()
                r["updated_at"] = _now_iso()
                return deepcopy(r)
        return None

    def _list_his_drug_interactions_db() -> list[dict[str, Any]]:
        return deepcopy(_STATE["interactions"])

    def _find_his_drug_interaction_db(drug_a: str, drug_b: str) -> dict[str, Any] | None:
        a, b = drug_a.strip(), drug_b.strip()
        for row in _STATE["interactions"]:
            d1, d2 = row["drug_a"], row["drug_b"]
            if (d1 in a and d2 in b) or (d2 in a and d1 in b):
                return deepcopy(row)
        return None

    def _list_his_known_drugs_db() -> list[str]:
        seen: list[str] = []
        for row in _STATE["interactions"]:
            for k in ("drug_a", "drug_b"):
                if row[k] not in seen:
                    seen.append(row[k])
        return seen

    def _list_his_insurance_policies_db() -> list[dict[str, Any]]:
        return deepcopy(_STATE["policies"])

    def _get_his_insurance_policy_db(insurance_type: str) -> dict[str, Any] | None:
        t = insurance_type.strip()
        for row in _STATE["policies"]:
            if row["insurance_type"] == t:
                return deepcopy(row)
        return None

    def _get_his_appointment_by_key_db(idempotency_key: str) -> dict[str, Any] | None:
        row = _STATE["appointments"].get(idempotency_key)
        return deepcopy(row) if row else None

    def _save_his_appointment_db(record: dict[str, Any]) -> bool:
        key = record["idempotency_key"]
        if key not in _STATE["appointments"]:
            _STATE["appointments"][key] = deepcopy(record)
            for s in _STATE["slots"]:
                if s["department"] == record["department"] and s["slot_time"] == record["slot"]:
                    tq = max(1, int(s.get("total_quota") or 20))
                    s["booked_count"] = min(tq, int(s.get("booked_count") or 0) + 1)
                    s["is_available"] = s["booked_count"] < tq
        return True

    def _list_eval_cases_db() -> list[dict[str, Any]]:
        return deepcopy(_STATE["eval_cases"])

    def _list_medical_docs_db() -> list[dict[str, Any]]:
        return deepcopy(_STATE["medical_docs"])

    def _list_patient_records_db(limit: int = 100) -> list[dict[str, Any]]:
        rows = sorted(_STATE["patients"].values(), key=lambda r: r.get("updated_at") or "", reverse=True)
        return deepcopy(rows[:limit])

    def _upsert_patient_record_db(record: dict[str, Any]) -> bool:
        copy = deepcopy(record)
        copy.setdefault("created_at", _now_iso())
        copy["updated_at"] = _now_iso()
        _STATE["patients"][copy["patient_id"]] = copy
        return True

    def _list_mdt_invitations_db(limit: int = 50) -> list[dict[str, Any]]:
        rows = sorted(_STATE["mdt_invitations"].values(), key=lambda r: r.get("created_at") or "", reverse=True)
        return deepcopy(rows[:limit])

    def _upsert_mdt_invitation_db(record: dict[str, Any]) -> bool:
        copy = deepcopy(record)
        copy.setdefault("created_at", _now_iso())
        copy["updated_at"] = _now_iso()
        _STATE["mdt_invitations"][copy["invite_id"]] = copy
        return True

    def _hitl_save_pending(
        token: str,
        session_id: str,
        message: str,
        draft_reply: str,
        agent_path: list[str] | None = None,
        risk_level: str = "high",
        tool_calls: list[Any] | None = None,
    ) -> None:
        from app.agents.pii import redact_pii, redact_value

        sla_iso, remaining, breached = hitl_mod._compute_sla(None)
        _STATE["hitl_pending"][token] = {
            "token": token,
            "session_id": session_id,
            "message": redact_pii(message).redacted_text,
            "draft_reply": redact_pii(draft_reply).redacted_text,
            "agent_path": list(agent_path or []),
            "risk_level": risk_level,
            "tool_calls": redact_value(hitl_mod._serialize_tools(tool_calls)),
            "sla_deadline": sla_iso,
            "sla_remaining_seconds": remaining,
            "sla_breached": breached,
            "created_at": _now_iso(),
            "status": "pending",
            "doctor_id": None,
            "note": None,
            "resolved_at": None,
        }

    def _hitl_pop_pending(token: str) -> dict[str, Any] | None:
        row = _STATE["hitl_pending"].get(token)
        if not row or row.get("status") != "pending":
            return None
        return deepcopy(row)

    def _hitl_resolve(
        token: str,
        *,
        status: str,
        doctor_id: str,
        note: str | None,
        pending_snapshot: dict[str, Any] | None = None,
    ) -> None:
        row = _STATE["hitl_pending"].get(token)
        if row:
            row["status"] = status
            row["doctor_id"] = doctor_id
            row["note"] = note
            row["resolved_at"] = _now_iso()

    def _hitl_list_pending(limit: int = 50) -> list[dict[str, Any]]:
        rows = [deepcopy(r) for r in _STATE["hitl_pending"].values() if r.get("status") == "pending"]
        return rows[:limit]

    def _hitl_list_history(limit: int = 50) -> list[dict[str, Any]]:
        rows = [deepcopy(r) for r in _STATE["hitl_pending"].values() if r.get("status") != "pending"]
        rows.sort(key=lambda r: r.get("resolved_at") or r.get("created_at") or "", reverse=True)
        return rows[:limit]

    db_mod.get_staff_credential = _get_staff_credential  # type: ignore[assignment]
    db_mod.claim_staff_credential = _claim_staff_credential  # type: ignore[assignment]
    db_mod.upsert_chat_session = _upsert_chat_session  # type: ignore[assignment]
    db_mod.list_chat_sessions = _list_chat_sessions  # type: ignore[assignment]
    db_mod.save_audit_log = _save_audit_log  # type: ignore[assignment]
    db_mod.list_audit_logs = _list_audit_logs  # type: ignore[assignment]
    db_mod.list_his_slots_db = _list_his_slots_db  # type: ignore[assignment]
    db_mod.get_his_slot_load_stats_db = _get_his_slot_load_stats_db  # type: ignore[assignment]
    db_mod.list_his_doctors_db = _list_his_doctors_db  # type: ignore[assignment]
    db_mod.update_his_doctor_status_db = _update_his_doctor_status_db  # type: ignore[assignment]
    db_mod.list_his_drug_interactions_db = _list_his_drug_interactions_db  # type: ignore[assignment]
    db_mod.find_his_drug_interaction_db = _find_his_drug_interaction_db  # type: ignore[assignment]
    db_mod.list_his_known_drugs_db = _list_his_known_drugs_db  # type: ignore[assignment]
    db_mod.list_his_insurance_policies_db = _list_his_insurance_policies_db  # type: ignore[assignment]
    db_mod.get_his_insurance_policy_db = _get_his_insurance_policy_db  # type: ignore[assignment]
    db_mod.get_his_appointment_by_key_db = _get_his_appointment_by_key_db  # type: ignore[assignment]
    db_mod.save_his_appointment_db = _save_his_appointment_db  # type: ignore[assignment]
    db_mod.list_eval_cases_db = _list_eval_cases_db  # type: ignore[assignment]
    db_mod.list_medical_docs_db = _list_medical_docs_db  # type: ignore[assignment]
    db_mod.list_patient_records_db = _list_patient_records_db  # type: ignore[assignment]
    db_mod.upsert_patient_record_db = _upsert_patient_record_db  # type: ignore[assignment]
    db_mod.list_mdt_invitations_db = _list_mdt_invitations_db  # type: ignore[assignment]
    db_mod.upsert_mdt_invitation_db = _upsert_mdt_invitation_db  # type: ignore[assignment]

    # Also update imported aliases inside domain modules
    import app.auth as auth_mod
    import app.mdt_store as mdt_mod
    import app.patient_store as pat_mod
    import app.agents.his_client as his_mod
    import app.agents.rag as rag_mod
    import app.agents.eval as eval_mod
    import app.agents.traces as traces_mod

    auth_mod.get_staff_credential = _get_staff_credential  # type: ignore[assignment]
    auth_mod.claim_staff_credential = _claim_staff_credential  # type: ignore[assignment]
    pat_mod.list_patient_records_db = _list_patient_records_db  # type: ignore[assignment]
    pat_mod.upsert_patient_record_db = _upsert_patient_record_db  # type: ignore[assignment]
    mdt_mod.list_mdt_invitations_db = _list_mdt_invitations_db  # type: ignore[assignment]
    mdt_mod.upsert_mdt_invitation_db = _upsert_mdt_invitation_db  # type: ignore[assignment]
    his_mod.list_his_slots_db = _list_his_slots_db  # type: ignore[assignment]
    his_mod.get_his_slot_load_stats_db = _get_his_slot_load_stats_db  # type: ignore[assignment]
    his_mod.list_his_doctors_db = _list_his_doctors_db  # type: ignore[assignment]
    his_mod.update_his_doctor_status_db = _update_his_doctor_status_db  # type: ignore[assignment]
    his_mod.find_his_drug_interaction_db = _find_his_drug_interaction_db  # type: ignore[assignment]
    his_mod.list_his_known_drugs_db = _list_his_known_drugs_db  # type: ignore[assignment]
    his_mod.get_his_insurance_policy_db = _get_his_insurance_policy_db  # type: ignore[assignment]
    his_mod.get_his_appointment_by_key_db = _get_his_appointment_by_key_db  # type: ignore[assignment]
    his_mod.save_his_appointment_db = _save_his_appointment_db  # type: ignore[assignment]
    rag_mod.list_medical_docs_db = _list_medical_docs_db  # type: ignore[assignment]
    eval_mod.list_eval_cases_db = _list_eval_cases_db  # type: ignore[assignment]
    traces_mod.save_audit_log = _save_audit_log  # type: ignore[assignment]
    traces_mod.list_audit_logs = _list_audit_logs  # type: ignore[assignment]

    hitl_mod.save_pending = _hitl_save_pending  # type: ignore[assignment]
    hitl_mod.pop_pending = _hitl_pop_pending  # type: ignore[assignment]
    hitl_mod.resolve = _hitl_resolve  # type: ignore[assignment]
    hitl_mod.list_pending = _hitl_list_pending  # type: ignore[assignment]
    hitl_mod.list_history = _hitl_list_history  # type: ignore[assignment]


def ensure_test_db_ready() -> None:
    import app.db as db_mod
    from app.config import get_settings

    get_settings.cache_clear()
    if os.getenv("DATABASE_URL", "").strip():
        pool = db_mod.get_pool()
        if pool is not None:
            db_mod.init_schema()
            db_mod.run_seed_sql()
            return
    _install_in_memory_db_double()


try:
    import pytest

    @pytest.fixture(scope="session", autouse=True)
    def _setup_test_database() -> Iterator[None]:
        ensure_test_db_ready()
        yield
except ImportError:
    pass
