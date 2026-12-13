"""Hospital MDT (Multi-Disciplinary Team) consultation invitation store."""
from __future__ import annotations

import threading
import uuid
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any

from app.agents.his_client import get_his_client
from app.agents.pii import redact_pii
from app.db import list_mdt_invitations_db, upsert_mdt_invitation_db
from app.models.schemas import MdtInviteRequest, MdtInviteStatus

_LOCK = threading.Lock()
_MEMORY_INVITES: dict[str, dict[str, Any]] = {}


def _all_invitations() -> list[dict[str, Any]]:
    db_rows = list_mdt_invitations_db(100)
    with _LOCK:
        merged: dict[str, dict[str, Any]] = {
            k: deepcopy(v) for k, v in _MEMORY_INVITES.items()
        }
        for row in db_rows:
            merged[row["invite_id"]] = row
        items = list(merged.values())
    items.sort(key=lambda x: str(x.get("created_at") or ""), reverse=True)
    return items


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except ValueError:
        return None


def _compute_response_seconds(created_at: str | None, responded_at: datetime) -> int | None:
    start = _parse_iso(created_at)
    if not start:
        return None
    diff = int((responded_at - start).total_seconds())
    return max(0, diff)


def list_invitations(
    *,
    doctor_id: str | None = None,
    patient_id: str | None = None,
    status: str | None = None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    doc_q = (doctor_id or "").strip()
    pat_q = (patient_id or "").strip()
    status_q = (status or "").strip()
    rows = _all_invitations()
    out: list[dict[str, Any]] = []
    for r in rows:
        if doc_q and r["doctor_id"] != doc_q:
            continue
        if pat_q and (r.get("patient_id") or "") != pat_q:
            continue
        if status_q and status_q != "all" and r["status"] != status_q:
            continue
        out.append(r)
        if len(out) >= limit:
            break
    return out


def send_mdt_invitation(
    doctor_id: str,
    payload: MdtInviteRequest,
    *,
    invited_by: str = "工作台分诊台",
) -> dict[str, Any]:
    board = get_his_client().get_duty_board()
    target = next((d for d in board if d["doctor_id"] == doctor_id), None)
    if not target:
        raise KeyError(f"未找到医生排班信息：{doctor_id}")
    if not target.get("accepts_mdt"):
        raise ValueError(f"{target['name']}（{target['department']}）当前未开启 MDT 多学科会诊接收")

    now_iso = datetime.now(timezone.utc).isoformat()
    safe_reason = redact_pii(payload.reason).redacted_text.strip()
    invite = {
        "invite_id": f"MDT-{uuid.uuid4().hex[:6].upper()}",
        "doctor_id": target["doctor_id"],
        "doctor_name": target["name"],
        "doctor_title": target.get("title") or "",
        "department": target["department"],
        "consultation_room": target.get("consultation_room") or "",
        "patient_id": (payload.patient_id or "").strip() or None,
        "patient_summary": redact_pii(payload.patient_summary).redacted_text.strip(),
        "reason": safe_reason,
        "urgency": payload.urgency,
        "status": "pending",
        "invited_by": invited_by,
        "responded_at": None,
        "completed_at": None,
        "response_seconds": None,
        "consultation_minutes": "",
        "minutes_author": None,
        "minutes_updated_at": None,
        "timeline": [
            {
                "event_id": f"EVT-{uuid.uuid4().hex[:6].upper()}",
                "event_type": "dispatched",
                "status": "pending",
                "actor": invited_by,
                "note": f"发起会诊邀请至 {target['name']}（{target['department']}）",
                "timestamp": now_iso,
            }
        ],
        "created_at": now_iso,
        "updated_at": now_iso,
    }
    with _LOCK:
        _MEMORY_INVITES[invite["invite_id"]] = deepcopy(invite)
    upsert_mdt_invitation_db(invite)
    return invite


def update_invitation_status(
    invite_id: str,
    status: MdtInviteStatus,
    *,
    actor: str = "执业医师",
    note: str | None = None,
) -> dict[str, Any] | None:
    rows = _all_invitations()
    target = next((r for r in rows if r["invite_id"] == invite_id), None)
    if not target:
        return None

    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()
    updated = deepcopy(target)
    updated["status"] = status
    updated["updated_at"] = now_iso

    if status in ("accepted", "declined", "completed") and not updated.get("responded_at"):
        updated["responded_at"] = now_iso
        updated["response_seconds"] = _compute_response_seconds(
            updated.get("created_at"), now
        )

    if status == "completed":
        updated["completed_at"] = now_iso

    safe_note = redact_pii(note).redacted_text.strip() if note and note.strip() else ""
    status_text = {
        "pending": "重置为待响应",
        "accepted": "已接收并确认参与会诊",
        "completed": "已标记会诊完成",
        "declined": "已婉拒本次会诊",
    }.get(status, status)

    timeline = list(updated.get("timeline") or [])
    timeline.append(
        {
            "event_id": f"EVT-{uuid.uuid4().hex[:6].upper()}",
            "event_type": "status_changed",
            "status": status,
            "actor": actor,
            "note": f"{status_text}{f' · {safe_note}' if safe_note else ''}",
            "timestamp": now_iso,
        }
    )
    updated["timeline"] = timeline

    with _LOCK:
        _MEMORY_INVITES[invite_id] = deepcopy(updated)
    upsert_mdt_invitation_db(updated)
    return updated


def save_consultation_minutes(
    invite_id: str,
    consultation_minutes: str,
    *,
    actor: str = "执业医师",
    mark_completed: bool = False,
) -> dict[str, Any] | None:
    rows = _all_invitations()
    target = next((r for r in rows if r["invite_id"] == invite_id), None)
    if not target:
        return None

    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()
    safe_minutes = redact_pii(consultation_minutes).redacted_text.strip()

    updated = deepcopy(target)
    updated["consultation_minutes"] = safe_minutes
    updated["minutes_author"] = actor
    updated["minutes_updated_at"] = now_iso
    updated["updated_at"] = now_iso

    if mark_completed:
        updated["status"] = "completed"
        if not updated.get("responded_at"):
            updated["responded_at"] = now_iso
            updated["response_seconds"] = _compute_response_seconds(
                updated.get("created_at"), now
            )
        updated["completed_at"] = now_iso
    elif updated.get("status") == "pending":
        updated["status"] = "accepted"
        if not updated.get("responded_at"):
            updated["responded_at"] = now_iso
            updated["response_seconds"] = _compute_response_seconds(
                updated.get("created_at"), now
            )

    preview = safe_minutes[:64] + ("…" if len(safe_minutes) > 64 else "")
    timeline = list(updated.get("timeline") or [])
    timeline.append(
        {
            "event_id": f"EVT-{uuid.uuid4().hex[:6].upper()}",
            "event_type": "minutes_saved",
            "status": updated["status"],
            "actor": actor,
            "note": f"{'保存会诊纪要并标记完成' if mark_completed else '录入/更新会诊纪要'}：{preview}",
            "timestamp": now_iso,
        }
    )
    updated["timeline"] = timeline

    with _LOCK:
        _MEMORY_INVITES[invite_id] = deepcopy(updated)
    upsert_mdt_invitation_db(updated)
    return updated
