"""Patient electronic medical record store (PostgreSQL + seeded in-memory fallback)."""
from __future__ import annotations

import threading
import uuid
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any

from app.agents.pii import redact_pii
from app.db import list_patient_records_db, upsert_patient_record_db
from app.models.schemas import (
    PatientRecordCreate,
    PatientRecordUpdate,
    PatientVisitCreate,
)

_LOCK = threading.Lock()

_SEEDED_PATIENTS: list[dict[str, Any]] = [
    {
        "patient_id": "PAT-202601",
        "mrn": "MRN-20260101",
        "name": "陈建国",
        "gender": "男",
        "age": 61,
        "medical_history": ["冠心病（支架术后2年）", "2型糖尿病（10年）", "高脂血症"],
        "allergies": ["青霉素类过敏（皮疹）"],
        "visits": [
            {
                "visit_id": "VIS-1001",
                "visit_date": "2026-11-28",
                "department": "心内科",
                "doctor_name": "李明",
                "chief_complaint": "活动后偶发胸闷心悸1周",
                "diagnosis": "稳定性冠心病",
                "treatment_plan": "阿司匹林 100mg qd + 瑞舒伐他汀；拟评估冠脉造影复查（造影前需暂停二甲双胍）。",
            },
            {
                "visit_id": "VIS-1002",
                "visit_date": "2026-10-14",
                "department": "普通内科",
                "doctor_name": "王华",
                "chief_complaint": "空腹血糖波动，复查糖化血红蛋白",
                "diagnosis": "2型糖尿病血糖控制欠佳",
                "treatment_plan": "二甲双胍缓释片 0.5g bid，监测肾功能 eGFR。",
            },
        ],
        "notes": "长期服用阿司匹林及二甲双胍，造影或影像增强检查前注意双胍暂停窗口。",
        "created_at": "2026-10-14T08:30:00+00:00",
        "updated_at": "2026-11-28T10:15:00+00:00",
    },
    {
        "patient_id": "PAT-202602",
        "mrn": "MRN-20260102",
        "name": "李敏",
        "gender": "女",
        "age": 44,
        "medical_history": ["支气管哮喘", "胃食管反流病"],
        "allergies": ["阿司匹林不耐受（诱发哮喘）", "磺胺类过敏"],
        "visits": [
            {
                "visit_id": "VIS-2001",
                "visit_date": "2026-12-03",
                "department": "消化内科",
                "doctor_name": "陈静",
                "chief_complaint": "餐后反酸烧心伴上腹隐痛2周",
                "diagnosis": "反流性食管炎",
                "treatment_plan": "质子泵抑制剂规律抑酸4周，避免非甾体抗炎药（NSAIDs）。",
            }
        ],
        "notes": "NSAIDs 类镇痛药禁用，需注意呼吸道与消化道症状交叉。",
        "created_at": "2026-11-10T09:00:00+00:00",
        "updated_at": "2026-12-03T14:20:00+00:00",
    },
    {
        "patient_id": "PAT-202603",
        "mrn": "MRN-20260103",
        "name": "王芳",
        "gender": "女",
        "age": 56,
        "medical_history": ["高血压3级", "偏头痛", "慢性肾病2期"],
        "allergies": ["含碘造影剂轻度过敏（荨麻疹）"],
        "visits": [
            {
                "visit_id": "VIS-3001",
                "visit_date": "2026-12-06",
                "department": "神经内科",
                "doctor_name": "张敏",
                "chief_complaint": "反复搏动性头痛伴轻度眩晕3天",
                "diagnosis": "偏头痛急性发作期 / 高血压相关性头痛",
                "treatment_plan": "完善血压监测及头颅平扫 MRI（避免含碘造影剂），必要时申请神经-心内 MDT 评估。",
            }
        ],
        "notes": "需优先选择非碘造影检查，慎用肾毒性药物。",
        "created_at": "2026-12-01T11:00:00+00:00",
        "updated_at": "2026-12-06T16:10:00+00:00",
    },
]

_MEMORY_PATIENTS: dict[str, dict[str, Any]] = {
    row["patient_id"]: deepcopy(row) for row in _SEEDED_PATIENTS
}


def _clean_tags(items: list[str] | None) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in items or []:
        cleaned = redact_pii(str(raw)).redacted_text.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            out.append(cleaned[:80])
    return out


def _ensure_seeded_in_db() -> list[dict[str, Any]]:
    rows = list_patient_records_db(200)
    if rows:
        return rows
    # Merge/seed local records if DB is unavailable or empty
    return []


def _get_all_records() -> list[dict[str, Any]]:
    db_rows = _ensure_seeded_in_db()
    with _LOCK:
        merged: dict[str, dict[str, Any]] = {
            k: deepcopy(v) for k, v in _MEMORY_PATIENTS.items()
        }
        for row in db_rows:
            merged[row["patient_id"]] = row
        records = list(merged.values())
    records.sort(key=lambda r: str(r.get("updated_at") or ""), reverse=True)
    return records


def list_patients(query: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
    q = (query or "").strip().lower()
    records = _get_all_records()
    if not q:
        return records[:limit]

    matched: list[dict[str, Any]] = []
    for r in records:
        visit_blob = " ".join(
            f"{v.get('department', '')} {v.get('doctor_name', '')} {v.get('chief_complaint', '')} {v.get('diagnosis', '')} {v.get('treatment_plan', '')}"
            for v in (r.get("visits") or [])
        )
        hay = " ".join(
            [
                str(r.get("patient_id") or ""),
                str(r.get("mrn") or ""),
                str(r.get("name") or ""),
                " ".join(r.get("medical_history") or []),
                " ".join(r.get("allergies") or []),
                str(r.get("notes") or ""),
                visit_blob,
            ]
        ).lower()
        if q in hay:
            matched.append(r)
    return matched[:limit]


def get_patient(patient_id: str) -> dict[str, Any] | None:
    target = patient_id.strip()
    for r in _get_all_records():
        if r["patient_id"] == target or r["mrn"] == target:
            return r
    return None


def create_patient(payload: PatientRecordCreate) -> dict[str, Any]:
    now_iso = datetime.now(timezone.utc).isoformat()
    patient_id = f"PAT-{uuid.uuid4().hex[:6].upper()}"
    mrn = (payload.mrn or "").strip() or f"MRN-{datetime.now(timezone.utc).strftime('%Y%m%d')}-{uuid.uuid4().hex[:4].upper()}"

    # Ensure unique MRN across existing records
    existing = _get_all_records()
    if any(r["mrn"].lower() == mrn.lower() for r in existing):
        raise ValueError(f"病历号 {mrn} 已存在")

    visits: list[dict[str, Any]] = []
    if payload.initial_visit is not None:
        iv = payload.initial_visit
        visits.append(
            {
                "visit_id": f"VIS-{uuid.uuid4().hex[:6].upper()}",
                "visit_date": (iv.visit_date or "").strip()
                or datetime.now(timezone.utc).strftime("%Y-%m-%d"),
                "department": iv.department.strip(),
                "doctor_name": (iv.doctor_name or "接诊医师").strip(),
                "chief_complaint": redact_pii(iv.chief_complaint).redacted_text.strip(),
                "diagnosis": redact_pii(iv.diagnosis).redacted_text.strip(),
                "treatment_plan": redact_pii(iv.treatment_plan).redacted_text.strip(),
            }
        )

    record = {
        "patient_id": patient_id,
        "mrn": mrn,
        "name": payload.name.strip(),
        "gender": payload.gender,
        "age": int(payload.age),
        "medical_history": _clean_tags(payload.medical_history),
        "allergies": _clean_tags(payload.allergies),
        "visits": visits,
        "notes": redact_pii(payload.notes).redacted_text.strip()
        if payload.notes and payload.notes.strip()
        else None,
        "created_at": now_iso,
        "updated_at": now_iso,
    }

    with _LOCK:
        _MEMORY_PATIENTS[patient_id] = deepcopy(record)
    upsert_patient_record_db(record)
    return record


def update_patient(patient_id: str, payload: PatientRecordUpdate) -> dict[str, Any] | None:
    existing = get_patient(patient_id)
    if not existing:
        return None
    updated = deepcopy(existing)
    if payload.name is not None:
        updated["name"] = payload.name.strip()
    if payload.gender is not None:
        updated["gender"] = payload.gender
    if payload.age is not None:
        updated["age"] = int(payload.age)
    if payload.medical_history is not None:
        updated["medical_history"] = _clean_tags(payload.medical_history)
    if payload.allergies is not None:
        updated["allergies"] = _clean_tags(payload.allergies)
    if payload.notes is not None:
        updated["notes"] = (
            redact_pii(payload.notes).redacted_text.strip()
            if payload.notes.strip()
            else None
        )
    updated["updated_at"] = datetime.now(timezone.utc).isoformat()

    with _LOCK:
        _MEMORY_PATIENTS[updated["patient_id"]] = deepcopy(updated)
    upsert_patient_record_db(updated)
    return updated


def add_patient_visit(patient_id: str, payload: PatientVisitCreate) -> dict[str, Any] | None:
    existing = get_patient(patient_id)
    if not existing:
        return None
    updated = deepcopy(existing)
    visit = {
        "visit_id": f"VIS-{uuid.uuid4().hex[:6].upper()}",
        "visit_date": (payload.visit_date or "").strip()
        or datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "department": payload.department.strip(),
        "doctor_name": (payload.doctor_name or "接诊医师").strip(),
        "chief_complaint": redact_pii(payload.chief_complaint).redacted_text.strip(),
        "diagnosis": redact_pii(payload.diagnosis).redacted_text.strip(),
        "treatment_plan": redact_pii(payload.treatment_plan).redacted_text.strip(),
    }
    updated["visits"] = [visit, *list(updated.get("visits") or [])]
    updated["updated_at"] = datetime.now(timezone.utc).isoformat()

    with _LOCK:
        _MEMORY_PATIENTS[updated["patient_id"]] = deepcopy(updated)
    upsert_patient_record_db(updated)
    return updated


def build_patient_export_report(
    patient_id: str,
    mdt_consultations: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    record = get_patient(patient_id)
    if not record:
        return None

    visits = list(record.get("visits") or [])
    departments = list(
        dict.fromkeys(
            str(v.get("department") or "").strip()
            for v in visits
            if str(v.get("department") or "").strip()
        )
    )
    allergies = list(record.get("allergies") or [])
    history = list(record.get("medical_history") or [])
    mdt_list = list(mdt_consultations or [])
    now_iso = datetime.now(timezone.utc).isoformat()
    report_id = f"EMR-{record['mrn']}-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}"

    summary = {
        "total_visits": len(visits),
        "departments_visited": departments,
        "latest_visit_date": visits[0].get("visit_date") if visits else None,
        "has_allergies": len(allergies) > 0,
        "allergy_alert": " / ".join(allergies) if allergies else "无明确药物/食物过敏",
        "medical_history_count": len(history),
        "related_mdt_count": len(mdt_list),
    }

    lines = [
        f"# 患者电子病历与诊疗摘要报告（{record['mrn']}）",
        "",
        f"- **报告编号**：{report_id}",
        f"- **导出时间**：{now_iso}",
        f"- **患者姓名**：{record['name']}（{record['gender']} · {record['age']} 岁）",
        f"- **患者编号**：{record['patient_id']} | **病历号**：{record['mrn']}",
        "",
        "## 一、既往病史与过敏史",
        f"- **既往病史**：{' / '.join(history) if history else '暂无记录'}",
        f"- **过敏史警示**：{summary['allergy_alert']}",
    ]
    if record.get("notes"):
        lines.append(f"- **临床备注**：{record['notes']}")

    lines.extend(["", f"## 二、既往诊疗记录（共 {len(visits)} 条）"])
    if not visits:
        lines.append("- 暂无既往诊疗记录")
    else:
        for idx, v in enumerate(visits, 1):
            lines.extend(
                [
                    f"### {idx}. {v.get('visit_date', '')} · {v.get('department', '')}（接诊医师：{v.get('doctor_name', '接诊医师')}）",
                    f"- **主诉**：{v.get('chief_complaint', '')}",
                    f"- **临床诊断**：{v.get('diagnosis', '')}",
                    f"- **处置与用药建议**：{v.get('treatment_plan') or '无'}",
                    "",
                ]
            )

    lines.extend([f"## 三、院内多学科会诊（MDT）记录（共 {len(mdt_list)} 条）"])
    if not mdt_list:
        lines.append("- 暂未发起关联该患者的 MDT 多学科会诊")
    else:
        for inv in mdt_list:
            lines.extend(
                [
                    f"### {inv.get('invite_id')} · {inv.get('doctor_name')}（{inv.get('department')} · {inv.get('status')}）",
                    f"- **会诊事由**：{inv.get('reason')}",
                    f"- **会诊纪要**：{inv.get('consultation_minutes') or '尚待录入'}",
                    "",
                ]
            )

    lines.extend(["---", "（本报告由医院 Agent 工作台生成，仅作院内辅助诊疗参考，不替代执业医师签名病历。）"])

    return {
        "report_id": report_id,
        "exported_at": now_iso,
        "version": "3.0.0",
        "patient": record,
        "summary": summary,
        "mdt_consultations": mdt_list,
        "markdown_summary": "\n".join(lines),
    }
