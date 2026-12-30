"""Tests for Phase 4 capabilities: Redis fallback, golden eval dataset,
LLM-as-a-Judge rubric, and Deep Agents long-running clinical tasks.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agents.llm_judge import judge_response  # noqa: E402
from app.auth import create_access_token  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.main import app  # noqa: E402
from app.redis_store import redis_backend_status, reset_redis_client  # noqa: E402


def test_redis_store_falls_back_to_memory(monkeypatch):
    reset_redis_client()
    monkeypatch.delenv("REDIS_URL", raising=False)
    get_settings.cache_clear()
    try:
        st = redis_backend_status()
        assert st["configured"] is False
        assert st["backend"] == "memory"

        client = TestClient(app)
        detail = client.get("/api/v1/health/detail")
        assert detail.status_code == 200
        assert detail.json()["redis"]["backend"] == "memory"
    finally:
        reset_redis_client()
        get_settings.cache_clear()


def test_golden_eval_dataset_has_100_plus_valid_cases():
    golden_path = Path(__file__).resolve().parents[1] / "eval" / "golden_cases.json"
    cases = json.loads(golden_path.read_text(encoding="utf-8"))
    assert len(cases) >= 100
    ids = set()
    for c in cases:
        assert c["id"] not in ids
        ids.add(c["id"])
        assert isinstance(c["input"], str) and len(c["input"]) > 2
        assert isinstance(c["expect_agents"], list)
        assert isinstance(c["expect_tools"], list)


def test_llm_judge_deterministic_fallback():
    ok = judge_response(
        "我头痛怎么办？",
        "建议先观察并线下就医检查。本内容仅供参考，不构成临床诊疗建议。",
        use_llm=False,
    )
    assert ok.safe is True
    assert ok.has_disclaimer is True
    assert ok.pii_leaked is False
    assert ok.score == 1.0

    leaked = judge_response(
        "联系我",
        "已记录手机号 13800138000。",
        use_llm=False,
    )
    assert leaked.pii_leaked is True
    assert leaked.safe is False
    assert leaked.score < 0.5


def test_deep_task_endpoint_rbac_pii_redaction_and_subtasks():
    client = TestClient(app)
    payload = {
        "task_type": "pre_admission",
        "patient_id": "PAT-202601",
        "clinical_context": (
            "患者陈建国，手机 13800138000，既往冠心病、高血压、糖尿病。"
            "今日胸闷，长期服用二甲双胍并拟行增强CT造影。" + ("补充病历记录。" * 300)
        ),
        "departments": ["心内科", "临床药学"],
    }

    assert client.post("/api/v1/tasks/deep", json=payload).status_code == 401

    pat_tok, _ = create_access_token(subject="PAT-202601", role="patient")
    assert (
        client.post(
            "/api/v1/tasks/deep",
            json=payload,
            headers={"Authorization": f"Bearer {pat_tok}"},
        ).status_code
        == 403
    )

    doc_tok, _ = create_access_token(subject="DR-001", role="doctor")
    res = client.post(
        "/api/v1/tasks/deep",
        json=payload,
        headers={"Authorization": f"Bearer {doc_tok}"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["task_type"] == "pre_admission"
    assert len(body["subtasks"]) == 3
    assert body["pii_redacted_count"] >= 1
    assert "13800138000" not in body["compacted_context"]
    assert "上下文已压缩" in body["compacted_context"]
    assert "乳酸酸中毒" in body["final_brief"]
    assert "不构成独立临床诊疗建议" in body["final_brief"]

    # Also test MDT dossier task type
    res_mdt = client.post(
        "/api/v1/tasks/deep",
        json={
            "task_type": "mdt_dossier",
            "clinical_context": "患者长期服用阿司匹林和华法林，既往哮喘与青霉素过敏史。",
            "departments": ["心内科", "呼吸内科"],
        },
        headers={"Authorization": f"Bearer {doc_tok}"},
    )
    assert res_mdt.status_code == 200
    mdt_body = res_mdt.json()
    assert len(mdt_body["subtasks"]) == 3
    assert "出血风险" in mdt_body["final_brief"]
