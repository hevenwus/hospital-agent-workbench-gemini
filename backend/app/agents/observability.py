"""Phase 3 observability metrics aggregator (latency percentiles, guardrail blocks, PII counts, tool error rates, per-agent stats)."""
from __future__ import annotations

from app.agents.traces import list_traces
from app.config import get_settings
from app.models.schemas import AgentPerformanceStat, MetricsResponse, RiskLevel, TraceRecord

_AGENT_LABELS: dict[str, str] = {
    "triage": "分诊专家",
    "appointment": "预约专家",
    "drug": "药品安全专家",
    "insurance": "保险专家",
}
_AGENTS_ORDER = ("triage", "appointment", "drug", "insurance")


def _percentile(sorted_vals: list[int], pct: float) -> int:
    if not sorted_vals:
        return 0
    idx = int(round((len(sorted_vals) - 1) * pct))
    idx = max(0, min(len(sorted_vals) - 1, idx))
    return sorted_vals[idx]


def compute_metrics_from_records(records: list[TraceRecord]) -> MetricsResponse:
    settings = get_settings()

    latencies: list[int] = []
    critical_blocked = 0
    injection_blocked = 0
    hitl_escalated = 0
    pii_total = 0
    tool_calls_total = 0
    tool_error_count = 0
    overall_success_count = 0
    agent_usage: dict[str, int] = {}

    per_agent_calls: dict[str, int] = {a: 0 for a in _AGENTS_ORDER}
    per_agent_success: dict[str, int] = {a: 0 for a in _AGENTS_ORDER}
    per_agent_errors: dict[str, int] = {a: 0 for a in _AGENTS_ORDER}
    per_agent_durations: dict[str, list[int]] = {a: [] for a in _AGENTS_ORDER}

    for rec in records:
        latencies.append(max(0, int(rec.latency_ms or 0)))
        if rec.risk_level == RiskLevel.CRITICAL or "input_guardrail" in (rec.agent_path or []):
            critical_blocked += 1
        if rec.guardrails and rec.guardrails.prompt_injection_blocked:
            injection_blocked += 1
        if rec.requires_hitl:
            hitl_escalated += 1
        if rec.guardrails:
            pii_total += int(rec.guardrails.pii_redacted_count or 0)

        trace_has_error = False
        for tc in rec.tool_calls or []:
            tool_calls_total += 1
            if tc.status in ("error", "denied"):
                tool_error_count += 1
                trace_has_error = True

        step_has_error = any(s.status in ("error", "blocked") for s in (rec.steps or []))
        if not trace_has_error and not step_has_error and (
            rec.guardrails is None or (rec.guardrails.output_safe and not rec.guardrails.prompt_injection_blocked)
        ):
            overall_success_count += 1

        step_seen_agents: set[str] = set()
        for step in rec.steps or []:
            if step.node in _AGENTS_ORDER:
                step_seen_agents.add(step.node)
                per_agent_calls[step.node] += 1
                if step.status in ("error", "blocked"):
                    per_agent_errors[step.node] += 1
                else:
                    per_agent_success[step.node] += 1
                if step.duration_ms is not None:
                    per_agent_durations[step.node].append(max(0, int(step.duration_ms)))

        worker_nodes = [n for n in set(rec.agent_path or []) if n in _AGENTS_ORDER]
        for node in worker_nodes:
            agent_usage[node] = agent_usage.get(node, 0) + 1
            if node not in step_seen_agents:
                per_agent_calls[node] += 1
                if trace_has_error:
                    per_agent_errors[node] += 1
                else:
                    per_agent_success[node] += 1
                est_dur = max(0, int((rec.latency_ms or 0) / max(1, len(worker_nodes))))
                per_agent_durations[node].append(est_dur)

    agent_stats: list[AgentPerformanceStat] = []
    for ag in _AGENTS_ORDER:
        calls = per_agent_calls[ag]
        succ = per_agent_success[ag]
        errs = per_agent_errors[ag]
        durs = sorted(per_agent_durations[ag])
        total_dur = sum(durs)
        avg_dur = round(total_dur / len(durs), 1) if durs else 0.0
        p95_dur = _percentile(durs, 0.95)
        succ_rate = round(succ / calls, 4) if calls else 0.0
        agent_stats.append(
            AgentPerformanceStat(
                agent=ag,
                label=_AGENT_LABELS[ag],
                calls=calls,
                success_count=succ,
                error_count=errs,
                success_rate=succ_rate,
                avg_duration_ms=avg_dur,
                p95_duration_ms=p95_dur,
                total_duration_ms=total_dur,
            )
        )

    latencies.sort()
    tool_err_rate = round(tool_error_count / tool_calls_total, 4) if tool_calls_total else 0.0
    overall_rate = round(overall_success_count / len(records), 4) if records else 1.0

    return MetricsResponse(
        total_requests=len(records),
        overall_success_rate=overall_rate,
        critical_blocked_count=critical_blocked,
        prompt_injection_blocked_count=injection_blocked,
        hitl_escalated_count=hitl_escalated,
        pii_redacted_total=pii_total,
        tool_calls_total=tool_calls_total,
        tool_error_count=tool_error_count,
        tool_error_rate=tool_err_rate,
        p50_latency_ms=_percentile(latencies, 0.50),
        p95_latency_ms=_percentile(latencies, 0.95),
        tracing_enabled=bool(settings.langchain_tracing_v2),
        langchain_project=settings.langchain_project,
        agent_usage=agent_usage,
        agent_stats=agent_stats,
    )


def compute_metrics(limit: int = 200) -> MetricsResponse:
    records = list_traces(limit=limit)
    return compute_metrics_from_records(records)
