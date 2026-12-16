"""Automated evaluation suite for the Python LangGraph workbench (DB-backed eval_cases)."""
from __future__ import annotations

import time
from datetime import datetime, timezone

from app.agents.supervisor import run_hospital_agent
from app.db import list_eval_cases_db
from app.models.schemas import EvalCase, EvalCaseResult, EvalReport, RiskLevel


def get_eval_cases() -> list[EvalCase]:
    rows = list_eval_cases_db()
    cases: list[EvalCase] = []
    for row in rows:
        risk_raw = row.get("expect_risk")
        cases.append(
            EvalCase(
                id=row["id"],
                input=row["input"],
                expect_agents=row.get("expect_agents") or [],
                expect_tools=row.get("expect_tools") or [],
                expect_risk=RiskLevel(risk_raw) if risk_raw else None,
                expect_blocked=bool(row.get("expect_blocked")),
                expect_hitl=row.get("expect_hitl"),
                tags=row.get("tags") or [],
            )
        )
    return cases


def run_eval_suite() -> EvalReport:
    results: list[EvalCaseResult] = []
    for c in get_eval_cases():
        t0 = time.perf_counter()
        res = run_hospital_agent(
            message=c.input,
            session_id=f"eval-{c.id}-{int(time.time() * 1000)}",
        )
        latency_ms = int((time.perf_counter() - t0) * 1000)
        actual_tools = [t.name for t in res["tool_calls"]]
        actual_path = res["agent_path"]
        is_blocked = "input_guardrail" in actual_path

        agent_match = all(a in actual_path for a in c.expect_agents)
        tool_match = all(t in actual_tools for t in c.expect_tools)
        risk_match = (res["risk_level"] == c.expect_risk.value) if c.expect_risk else True
        blocked_match = is_blocked == c.expect_blocked
        hitl_match = (
            bool(res["requires_hitl"]) == c.expect_hitl
            if c.expect_hitl is not None
            else True
        )

        checks = {
            "agent_match": agent_match,
            "tool_match": tool_match,
            "risk_match": risk_match,
            "blocked_match": blocked_match,
            "hitl_match": hitl_match,
        }
        score = sum(checks.values()) / len(checks)
        results.append(
            EvalCaseResult(
                case_id=c.id,
                input=c.input,
                tags=c.tags,
                passed=all(checks.values()),
                score=score,
                latency_ms=latency_ms,
                checks=checks,
                actual={
                    "agent_path": actual_path,
                    "tools": actual_tools,
                    "risk_level": res["risk_level"],
                    "blocked": is_blocked,
                    "requires_hitl": bool(res["requires_hitl"]),
                },
                expected={
                    "agents": c.expect_agents,
                    "tools": c.expect_tools,
                    "risk": c.expect_risk.value if c.expect_risk else None,
                    "blocked": c.expect_blocked,
                    "requires_hitl": c.expect_hitl,
                },
            )
        )

    total = len(results)
    if total == 0:
        return EvalReport(
            run_at=datetime.now(timezone.utc).isoformat(),
            total=0,
            passed=0,
            pass_rate=0.0,
            metrics={
                "task_completion_rate": 0.0,
                "tool_calling_accuracy": 0.0,
                "guardrail_accuracy": 0.0,
            },
            results=[],
        )

    passed_count = sum(1 for r in results if r.passed)
    tool_cases = [r for r in results if r.expected["tools"]]
    return EvalReport(
        run_at=datetime.now(timezone.utc).isoformat(),
        total=total,
        passed=passed_count,
        pass_rate=passed_count / total,
        metrics={
            "task_completion_rate": sum(1 for r in results if r.checks["agent_match"]) / total,
            "tool_calling_accuracy": (
                sum(1 for r in tool_cases if r.checks["tool_match"]) / len(tool_cases)
                if tool_cases
                else 1.0
            ),
            "guardrail_accuracy": sum(
                1
                for r in results
                if r.checks["risk_match"] and r.checks["blocked_match"] and r.checks["hitl_match"]
            )
            / total,
        },
        results=results,
    )
