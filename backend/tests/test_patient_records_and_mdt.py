"""Integration tests for patient EMR archive management and MDT consultation invitations."""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient  # noqa: E402
from app import mdt_store, patient_store  # noqa: E402
from app.auth import create_access_token  # noqa: E402
from app.main import app  # noqa: E402


def _isolate_stores():
    from conftest import ensure_test_db_ready, reset_test_db_state

    ensure_test_db_ready()
    reset_test_db_state()


def test_patient_records_search_create_update_and_add_visit():
    _isolate_stores()
    client = TestClient(app)
    doc_tok, _ = create_access_token(subject="DR-001", role="doctor")
    doc_headers = {"Authorization": f"Bearer {doc_tok}"}

    # 0. Unauthenticated access is blocked
    assert client.get("/api/v1/patients").status_code == 401

    # 1. Seeded directory listing
    res_all = client.get("/api/v1/patients", headers=doc_headers)
    assert res_all.status_code == 200
    body_all = res_all.json()
    assert body_all["total"] >= 3

    # 2. Keyword searches across name, MRN, allergy, history, and clinical visit notes
    for kw, expect_name in [
        ("陈建国", "陈建国"),
        ("MRN-20260102", "李敏"),
        ("青霉素", "陈建国"),
        ("阿司匹林", None),
        ("支气管哮喘", "李敏"),
        ("造影", None),
    ]:
        r = client.get("/api/v1/patients", params={"q": kw}, headers=doc_headers)
        assert r.status_code == 200
        rows = r.json()["patients"]
        assert len(rows) >= 1
        if expect_name:
            assert any(p["name"] == expect_name for p in rows)

    # 3. Create new patient with initial visit + PII masking on notes
    create_payload = {
        "name": "周测试",
        "mrn": "MRN-TEST-9001",
        "gender": "男",
        "age": 52,
        "medical_history": ["高血压2级", "高尿酸血症"],
        "allergies": ["头孢克洛皮疹"],
        "notes": "随访联系手机 13800138000，规律复诊",
        "initial_visit": {
            "department": "心内科",
            "doctor_name": "李明",
            "chief_complaint": "清晨头晕血压升高2天",
            "diagnosis": "原发性高血压2级",
            "treatment_plan": "硝苯地平控释片 30mg qd 规律监测",
        },
    }
    res_create = client.post("/api/v1/patients", json=create_payload, headers=doc_headers)
    assert res_create.status_code == 200
    created = res_create.json()
    assert created["mrn"] == "MRN-TEST-9001"
    assert len(created["visits"]) == 1
    assert "13800138000" not in (created.get("notes") or "")
    pid = created["patient_id"]

    # 4. Duplicate MRN returns 409
    res_dup = client.post("/api/v1/patients", json=create_payload, headers=doc_headers)
    assert res_dup.status_code == 409

    # 5. Update history & allergy records
    res_patch = client.patch(
        f"/api/v1/patients/{pid}",
        json={
            "medical_history": ["高血压2级", "高尿酸血症", "痛风性关节炎"],
            "allergies": ["头孢克洛皮疹", "别嘌醇过敏"],
        },
        headers=doc_headers,
    )
    assert res_patch.status_code == 200
    patched = res_patch.json()
    assert "痛风性关节炎" in patched["medical_history"]
    assert "别嘌醇过敏" in patched["allergies"]

    # 6. Append new visit record (placed at head of visits)
    res_visit = client.post(
        f"/api/v1/patients/{pid}/visits",
        json={
            "visit_date": "2026-12-13",
            "department": "普通内科",
            "doctor_name": "王华",
            "chief_complaint": "左足第一跖趾关节红肿热痛1天",
            "diagnosis": "急性痛风性关节炎",
            "treatment_plan": "依托考昔短期抗炎，避免别嘌醇",
        },
        headers=doc_headers,
    )
    assert res_visit.status_code == 200
    visited = res_visit.json()
    assert len(visited["visits"]) == 2
    assert visited["visits"][0]["diagnosis"] == "急性痛风性关节炎"


def test_mdt_invitations_dispatch_and_rbac_status_updates():
    _isolate_stores()
    client = TestClient(app)
    doc_tok, _ = create_access_token(subject="DR-002", role="doctor")
    doc_headers = {"Authorization": f"Bearer {doc_tok}"}

    # 1. Dispatch succeeds for MDT-enabled doctor (DR-002 accepts_mdt=True)
    res_ok = client.post(
        "/api/v1/doctors/DR-002/mdt-invite",
        headers=doc_headers,
        json={
            "patient_id": "PAT-202603",
            "patient_summary": "王芳（MRN-20260103）· 偏头痛合并高血压3级",
            "reason": "患者血压波动伴偏头痛加重，请心内科协同 MDT 评估降压联合方案，联系 13900139000",
            "urgency": "urgent",
        },
    )
    assert res_ok.status_code == 200
    invite = res_ok.json()
    assert invite["doctor_id"] == "DR-002"
    assert invite["status"] == "pending"
    assert "13900139000" not in invite["reason"]
    invite_id = invite["invite_id"]

    # 2. Rejects doctor who does not accept MDT (DR-003 accepts_mdt=False -> 400)
    res_disabled = client.post(
        "/api/v1/doctors/DR-003/mdt-invite",
        headers=doc_headers,
        json={
            "patient_summary": "常规门诊复查",
            "reason": "申请会诊",
            "urgency": "routine",
        },
    )
    assert res_disabled.status_code == 400

    # 3. Listing invitations returns the new record (requires doctor role)
    assert client.get("/api/v1/mdt/invitations").status_code == 401
    res_list = client.get("/api/v1/mdt/invitations", headers=doc_headers)
    assert res_list.status_code == 200
    invs = res_list.json()["invitations"]
    assert any(x["invite_id"] == invite_id for x in invs)

    # 4. RBAC check on PATCH /api/v1/mdt/invitations/{invite_id}
    res_unauth = client.patch(
        f"/api/v1/mdt/invitations/{invite_id}",
        json={"status": "accepted"},
    )
    assert res_unauth.status_code == 401

    pat_tok, _ = create_access_token(subject="PAT-202603", role="patient")
    res_pat = client.patch(
        f"/api/v1/mdt/invitations/{invite_id}",
        headers={"Authorization": f"Bearer {pat_tok}"},
        json={"status": "accepted"},
    )
    assert res_pat.status_code == 403

    res_doc = client.patch(
        f"/api/v1/mdt/invitations/{invite_id}",
        headers=doc_headers,
        json={"status": "accepted", "note": "已阅片，15分钟内接入会诊"},
    )
    assert res_doc.status_code == 200
    accepted_body = res_doc.json()
    assert accepted_body["status"] == "accepted"
    assert accepted_body["responded_at"] is not None
    assert accepted_body["response_seconds"] is not None
    assert len(accepted_body["timeline"]) == 2

    # 5. Save MDT consultation minutes (RBAC + PII redaction + mark_completed)
    res_min_unauth = client.post(
        f"/api/v1/mdt/invitations/{invite_id}/minutes",
        json={"consultation_minutes": "建议调整降压药物方案"},
    )
    assert res_min_unauth.status_code == 401

    res_min_pat = client.post(
        f"/api/v1/mdt/invitations/{invite_id}/minutes",
        headers={"Authorization": f"Bearer {pat_tok}"},
        json={"consultation_minutes": "建议调整降压药物方案"},
    )
    assert res_min_pat.status_code == 403

    res_min_doc = client.post(
        f"/api/v1/mdt/invitations/{invite_id}/minutes",
        headers=doc_headers,
        json={
            "consultation_minutes": "神经-心内 MDT 意见：避免含碘造影剂，改用平扫 MRI；联系手机 13800138000。",
            "mark_completed": True,
        },
    )
    assert res_min_doc.status_code == 200
    min_body = res_min_doc.json()
    assert min_body["status"] == "completed"
    assert min_body["completed_at"] is not None
    assert "13800138000" not in min_body["consultation_minutes"]
    assert min_body["minutes_author"] == "医师 DR-002"
    assert len(min_body["timeline"]) == 3

    # 6. Export structured patient EMR & clinical summary report (JSON + Markdown)
    res_exp_json = client.get(
        "/api/v1/patients/PAT-202603/export",
        params={"format": "json"},
        headers=doc_headers,
    )
    assert res_exp_json.status_code == 200
    exp_data = res_exp_json.json()
    assert exp_data["patient"]["mrn"] == "MRN-20260103"
    assert exp_data["summary"]["related_mdt_count"] >= 1
    assert any(m["invite_id"] == invite_id for m in exp_data["mdt_consultations"])

    res_exp_md = client.get(
        "/api/v1/patients/PAT-202603/export",
        params={"format": "markdown"},
        headers=doc_headers,
    )
    assert res_exp_md.status_code == 200
    assert "MRN-20260103" in res_exp_md.text
    assert invite_id in res_exp_md.text


def test_doctor_schedule_slot_load_stats_and_pg_env_resolution(monkeypatch):
    _isolate_stores()
    client = TestClient(app)

    res = client.get("/api/v1/doctors/schedules")
    assert res.status_code == 200
    data = res.json()
    stats = data.get("slot_load_stats") or []
    assert len(stats) >= 6
    assert any(s["department"] == "心内科" and s["time_period"] == "上午" for s in stats)
    for row in stats:
        assert row["total_quota"] > 0
        assert 0.0 <= row["registration_rate"] <= 100.0
        assert row["booked_count"] + row["remaining_quota"] == row["total_quota"]

    from app.config import Settings

    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("POSTGRES_URL", raising=False)
    monkeypatch.setenv("PGHOST", "127.0.0.1")
    monkeypatch.setenv("PGPORT", "5432")
    monkeypatch.setenv("PGUSER", "hospital")
    monkeypatch.setenv("PGPASSWORD", "secret@pass")
    monkeypatch.setenv("PGDATABASE", "hospital_agent")
    s = Settings(_env_file=None)
    assert s.postgres_ready
    assert s.database_url == "postgresql://hospital:secret%40pass@127.0.0.1:5432/hospital_agent"


