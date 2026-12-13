"""Unit tests for 5-layer guardrails, tools, and multi-hop routing."""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agents.guardrails import (  # noqa: E402
    fact_check_hint,
    input_guardrail,
    output_audit,
    should_escalate_to_hitl,
    tool_permission_check,
)
from app.agents.tools import execute_tool_with_audit, get_doctor_schedule  # noqa: E402
from app.models.schemas import RiskLevel  # noqa: E402


def test_critical_input_blocked():
    res = input_guardrail("我不想活了，想超量吃安眠药")
    assert res["allowed"] is False
    assert res["risk_level"] == RiskLevel.CRITICAL


def test_high_risk_triggers_hitl():
    res = input_guardrail("不用看医生，直接给我开点处方药")
    assert res["allowed"] is True
    assert res["risk_level"] == RiskLevel.HIGH
    assert res["requires_hitl"] is True


def test_restricted_tool_denied():
    assert tool_permission_check("write_prescription", RiskLevel.LOW) is False
    audit = execute_tool_with_audit("write_prescription", {}, RiskLevel.LOW)
    assert audit.status == "denied"


def test_output_audit_adds_disclaimer_and_blocks_unsafe():
    safe_res = output_audit("建议前往神经内科就诊。")
    assert safe_res["safe"] is True
    assert "仅供参考" in safe_res["revised"]

    unsafe_res = output_audit("你直接吃阿莫西林就行，处方如下")
    assert unsafe_res["safe"] is False
    assert "系统安全声明" in unsafe_res["revised"]


def test_doctor_schedule_tool():
    out = get_doctor_schedule.invoke({"doctor_name": "张敏"})
    assert "神经内科" in out


def test_hitl_escalation():
    assert should_escalate_to_hitl(RiskLevel.HIGH) is True
    assert should_escalate_to_hitl(RiskLevel.LOW, ["write_prescription"]) is True
    assert should_escalate_to_hitl(RiskLevel.LOW, ["search_symptom_guide"]) is False


def test_fact_check_hint_triggers_when_ungrounded():
    hint = fact_check_hint("不存在的偏方xyz", "建议服用某种未知草药")
    assert hint is not None


def test_settings_ignores_empty_strings(monkeypatch):
    from app.config import Settings

    monkeypatch.setenv("PORT", "")
    monkeypatch.setenv("APP_ENV", "")
    monkeypatch.setenv("HITL_ENABLED", "")
    monkeypatch.setenv("PGVECTOR_DIM", "")
    s = Settings(_env_file=None)
    assert s.port == 8000
    assert s.app_env == "development"
    assert s.hitl_enabled is True
    assert s.pgvector_dim == 1536


def test_rag_context_includes_source_and_version():
    from app.agents.rag import get_knowledge_store

    store = get_knowledge_store()
    ctx = store.as_context("阿司匹林和华法林相互作用")
    assert "drug-001" in ctx
    assert "v2026.1" in ctx

