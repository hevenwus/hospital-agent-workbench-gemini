"""End-to-end integration tests for Multi-Agent Supervisor orchestration (triage -> appointment -> drug).

Can be executed either via pytest or directly as a standalone integration script:
  pytest tests/test_multi_agent_workflow.py -v
  python tests/test_multi_agent_workflow.py
"""
from __future__ import annotations

import json
import sys
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient  # noqa: E402
from langchain_core.messages import HumanMessage  # noqa: E402

import app.agents.supervisor as sup_mod  # noqa: E402
from app.agents.supervisor import (  # noqa: E402
    _MAX_SUPERVISOR_HOPS,
    run_hospital_agent,
    supervisor_node,
)
from app.main import app  # noqa: E402


@contextmanager
def _deterministic_supervisor_mode() -> Iterator[None]:
    """Force deterministic rule-based Supervisor & expert execution for reproducible CI/CLI runs."""
    orig_has_key = sup_mod.has_llm_key
    sup_mod.has_llm_key = lambda: False
    try:
        yield
    finally:
        sup_mod.has_llm_key = orig_has_key


def test_e2e_triage_appointment_drug_supervisor_workflow() -> None:
    """Verify full Supervisor multi-agent orchestration: triage -> appointment -> drug -> final."""
    prompt = "我头痛两天还有点低烧，想挂明天上午的号，另外阿司匹林和华法林能一起吃吗？"
    session_id = f"e2e-multi-{uuid.uuid4().hex[:8]}"

    with _deterministic_supervisor_mode():
        result = run_hospital_agent(message=prompt, session_id=session_id)

    path = result["agent_path"]
    assert path == [
        "supervisor",
        "triage",
        "supervisor",
        "appointment",
        "supervisor",
        "drug",
        "supervisor",
        "final",
    ], f"Unexpected Supervisor agent_path: {path}"

    # Verify strict dependency order: 分诊 -> 预约 -> 药品安全检查
    assert path.index("triage") < path.index("appointment") < path.index("drug")

    # Verify cross-agent Handoff Blackboard propagation
    handoff = result["handoff_summary"]
    assert handoff.get("recommended_department") == "神经内科"
    assert handoff.get("appointment_department") == "神经内科"
    assert handoff.get("appointment_inherited_from_triage") is True
    assert handoff.get("checked_drugs") == ["阿司匹林", "华法林"]
    assert handoff.get("drug_interaction_risk") == "high"

    # Verify each expert invoked its domain tool
    tool_map = {t.name: t for t in result["tool_calls"]}
    assert "search_symptom_guide" in tool_map
    assert "query_appointment_slots" in tool_map
    assert "check_drug_interaction" in tool_map
    assert "高风险" in (tool_map["check_drug_interaction"].result or "")
    assert "神经内科" in (tool_map["query_appointment_slots"].result or "")

    # Verify enriched TraceStep payloads (input, output, state_diff, duration_ms)
    steps = result["steps"]
    step_nodes = [s.node for s in steps]
    for expected_node in (
        "input_guardrail",
        "supervisor",
        "triage",
        "appointment",
        "drug",
        "output_audit",
        "final",
    ):
        assert expected_node in step_nodes, f"Missing trace step node: {expected_node}"

    for s in steps:
        assert s.input_summary, f"Step {s.node} missing input_summary"
        assert s.output_summary, f"Step {s.node} missing output_summary"
        assert isinstance(s.state_diff, dict) and len(s.state_diff) > 0, (
            f"Step {s.node} missing state_diff"
        )

    # Verify final reply aggregates all three expert sections
    reply = result["reply"]
    assert "【分诊建议】" in reply
    assert "【预约信息】" in reply
    assert "【药品安全】" in reply
    assert result.get("routing_reason")


def test_http_chat_trace_pii_and_metrics_integration() -> None:
    """Verify POST /api/v1/chat, GET /api/v1/traces (no raw PII), and GET /api/v1/metrics."""
    session_id = f"e2e-http-{uuid.uuid4().hex[:8]}"
    payload = {
        "message": (
            "患者姓名：王五，手机 13800138000，头痛两天想挂明天上午的号，"
            "再查下阿司匹林和华法林能不能一起吃"
        ),
        "session_id": session_id,
    }

    with _deterministic_supervisor_mode():
        with TestClient(app) as client:
            resp = client.post("/api/v1/chat", json=payload)
            assert resp.status_code == 200, resp.text
            data = resp.json()

            assert data["session_id"] == session_id
            path = data["agent_path"]
            assert path.index("triage") < path.index("appointment") < path.index("drug")
            assert data["guardrails"]["pii_redacted_count"] >= 2
            assert data["handoff_summary"]["recommended_department"] == "神经内科"
            assert data["handoff_summary"]["appointment_inherited_from_triage"] is True
            assert data["trace_id"]

            # Inspect persisted trace via GET /api/v1/traces
            traces_resp = client.get("/api/v1/traces")
            assert traces_resp.status_code == 200
            traces_body = traces_resp.json()
            assert "mermaid" in traces_body
            matched = next(
                (t for t in traces_body["traces"] if t["trace_id"] == data["trace_id"]),
                None,
            )
            assert matched is not None, "Trace not found in /api/v1/traces"

            # Verify PII is completely masked in persisted trace & steps
            serialized_trace = json.dumps(matched, ensure_ascii=False)
            assert "王五" not in serialized_trace
            assert "13800138000" not in serialized_trace

            # Verify TraceStep I/O fields are present for frontend timeline
            expert_steps = [
                s for s in matched["steps"] if s["node"] in ("triage", "appointment", "drug")
            ]
            assert len(expert_steps) == 3
            for st in expert_steps:
                assert st.get("input_summary")
                assert st.get("output_summary")
                assert st.get("state_diff")

            # Verify observability metrics reflect multi-agent usage & per-agent stats
            metrics_resp = client.get("/api/v1/metrics")
            assert metrics_resp.status_code == 200
            metrics = metrics_resp.json()
            assert metrics["total_requests"] >= 1
            assert "overall_success_rate" in metrics
            assert metrics["agent_usage"].get("triage", 0) >= 1
            assert metrics["agent_usage"].get("appointment", 0) >= 1
            assert metrics["agent_usage"].get("drug", 0) >= 1
            stats_by_agent = {s["agent"]: s for s in metrics.get("agent_stats", [])}
            assert stats_by_agent["triage"]["calls"] >= 1
            assert stats_by_agent["appointment"]["calls"] >= 1
            assert stats_by_agent["drug"]["calls"] >= 1

            # Verify full JSON export endpoint & PII sanitization
            export_resp = client.get(f"/api/v1/traces/export?session_id={session_id}")
            assert export_resp.status_code == 200
            assert "attachment;" in export_resp.headers.get("content-disposition", "")
            export_body = export_resp.json()
            assert export_body["total_traces"] >= 1
            assert any(t["trace_id"] == data["trace_id"] for t in export_body["traces"])
            assert "agent_stats" in export_body
            serialized_export = json.dumps(export_body, ensure_ascii=False)
            assert "王五" not in serialized_export
            assert "13800138000" not in serialized_export


def test_sse_stream_multi_agent_events() -> None:
    """Verify POST /api/v1/chat/stream emits ordered stage, tool_call, final, and done events."""
    session_id = f"e2e-sse-{uuid.uuid4().hex[:8]}"
    payload = {
        "message": "我头痛两天还有点低烧，想挂明天上午的号，阿司匹林和华法林能一起吃吗？",
        "session_id": session_id,
    }

    events: list[tuple[str, dict]] = []
    with _deterministic_supervisor_mode():
        with TestClient(app) as client:
            with client.stream("POST", "/api/v1/chat/stream", json=payload) as stream:
                assert stream.status_code == 200
                cur_event = None
                for raw_line in stream.iter_lines():
                    line = raw_line.strip()
                    if not line:
                        continue
                    if line.startswith("event:"):
                        cur_event = line.split(":", 1)[1].strip()
                    elif line.startswith("data:") and cur_event:
                        events.append((cur_event, json.loads(line.split(":", 1)[1].strip())))
                        cur_event = None

    event_names = [e[0] for e in events]
    assert "stage" in event_names
    assert "tool_call" in event_names
    assert "final" in event_names
    assert event_names[-1] == "done"

    stage_nodes = [d.get("node") for ev, d in events if ev == "stage"]
    assert stage_nodes.index("triage") < stage_nodes.index("appointment") < stage_nodes.index("drug")

    final_data = next(d for ev, d in events if ev == "final")
    assert final_data["handoff_summary"]["recommended_department"] == "神经内科"
    assert final_data["handoff_summary"]["drug_interaction_risk"] == "high"


def test_multi_turn_memory_forced_routing_and_max_hop_guard() -> None:
    """Verify multi-turn session history, force_agent override, and max-hop loop protection."""
    session_id = f"e2e-mem-{uuid.uuid4().hex[:8]}"

    with _deterministic_supervisor_mode():
        with TestClient(app) as client:
            t1 = client.post(
                "/api/v1/chat",
                json={"message": "我头痛两天还有点低烧", "session_id": session_id},
            )
            assert t1.status_code == 200
            assert "triage" in t1.json()["agent_path"]

            t2 = client.post(
                "/api/v1/chat",
                json={"message": "帮我查下明天上午的号源", "session_id": session_id},
            )
            assert t2.status_code == 200
            assert t2.json()["agent_path"] == ["supervisor", "appointment", "supervisor", "final"]
            assert "神经内科" in t2.json()["reply"]

            hist = client.get(f"/api/v1/sessions/{session_id}")
            assert hist.status_code == 200
            assert len(hist.json()["messages"]) >= 2

            forced = client.post(
                "/api/v1/chat",
                json={
                    "message": "帮我看看症状和药品注意事项",
                    "session_id": f"e2e-force-{uuid.uuid4().hex[:8]}",
                    "force_agent": "drug",
                },
            )
            assert forced.status_code == 200
            assert forced.json()["agent_path"] == ["supervisor", "drug", "supervisor", "final"]

    # Verify max-hop loop guard forces FINISH once hop_count exceeds threshold
    guard_state = {
        "messages": [HumanMessage(content="测试最大跳数保护")],
        "hop_count": _MAX_SUPERVISOR_HOPS,
        "force_agent": "",
        "triage_result": "",
        "appointment_result": "",
        "drug_result": "",
        "insurance_result": "",
        "handoff_context": {},
        "routing_plan": [],
        "routing_reason": "",
        "mode": "rule_fallback",
    }
    guard_out = supervisor_node(guard_state)  # type: ignore[arg-type]
    assert guard_out["next_agent"] == "FINISH"
    assert guard_out["steps_log"][0]["state_diff"]["next_agent"] == "FINISH"


def main() -> int:
    tests = [
        ("E2E 多 Agent 协作 (triage -> appointment -> drug)", test_e2e_triage_appointment_drug_supervisor_workflow),
        ("HTTP Chat + Trace 脱敏 + Metrics 集成", test_http_chat_trace_pii_and_metrics_integration),
        ("SSE 流式阶段与工具事件验证", test_sse_stream_multi_agent_events),
        ("多轮记忆 + 强制路由 + 最大跳数保护", test_multi_turn_memory_forced_routing_and_max_hop_guard),
    ]
    print("=" * 68)
    print("Hospital Agent Workbench — Multi-Agent Supervisor Integration Suite")
    print("=" * 68)
    for label, fn in tests:
        fn()
        print(f"[PASS] {label}")
    print("-" * 68)
    print(f"All {len(tests)}/{len(tests)} integration checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
