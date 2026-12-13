"""API and internal state schemas aligned with frontend/src/lib/types.ts."""
from datetime import datetime
from enum import Enum
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator


class AgentType(str, Enum):
    SUPERVISOR = "supervisor"
    TRIAGE = "triage"
    APPOINTMENT = "appointment"
    INSURANCE = "insurance"
    DRUG = "drug"


class RiskLevel(str, Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"


class ChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=2000)
    session_id: str | None = None
    patient_id: str | None = None
    force_agent: AgentType | None = None

    @field_validator("message")
    @classmethod
    def strip_message(cls, v: str) -> str:
        return v.strip()


class ToolCallInfo(BaseModel):
    name: str
    args: dict[str, Any] = Field(default_factory=dict)
    result: str | None = None
    duration_ms: int | None = None
    status: Literal["ok", "denied", "error"] = "ok"


class GuardrailSummary(BaseModel):
    input_risk: RiskLevel
    input_reason: str | None = None
    output_safe: bool = True
    output_reason: str | None = None
    fact_check_hint: str | None = None
    hitl_escalated: bool = False
    pii_redacted_count: int = 0
    pii_categories: list[str] = Field(default_factory=list)
    prompt_injection_blocked: bool = False
    guard_llm_checked: bool = False


class ChatResponse(BaseModel):
    reply: str
    session_id: str
    agent_path: list[str] = Field(default_factory=list)
    risk_level: RiskLevel = RiskLevel.LOW
    requires_hitl: bool = False
    hitl_token: str | None = None
    tool_calls: list[ToolCallInfo] = Field(default_factory=list)
    latency_ms: int | None = None
    guardrails: GuardrailSummary | None = None
    trace_id: str | None = None
    routing_reason: str | None = None
    handoff_summary: dict[str, Any] = Field(default_factory=dict)


class HITLDecision(BaseModel):
    hitl_token: str
    approved: bool = False
    action: Literal["approve", "reject", "modify"] | None = None
    doctor_id: str | None = None
    note: str | None = None


class HITLResponse(BaseModel):
    status: Literal["approved", "rejected", "modified", "expired"]
    reply: str | None = None
    session_id: str
    agent_path: list[str] = Field(default_factory=list)
    requires_hitl: bool = False
    hitl_token: str | None = None


class HITLQueueItem(BaseModel):
    token: str
    session_id: str
    message: str
    draft_reply: str
    agent_path: list[str] = Field(default_factory=list)
    risk_level: RiskLevel = RiskLevel.HIGH
    tool_calls: list[ToolCallInfo] = Field(default_factory=list)
    status: str = "pending"
    sla_deadline: str | None = None
    sla_remaining_seconds: int | None = None
    sla_breached: bool = False
    doctor_id: str | None = None
    note: str | None = None
    created_at: str = ""
    resolved_at: str | None = None


class AuthStatusResponse(BaseModel):
    doctor_passcode_configured: bool
    doctor_claimed: bool
    requires_claim: bool


class DoctorAuthRequest(BaseModel):
    doctor_id: str = Field(..., min_length=2, max_length=64)
    passcode: str = Field(..., min_length=1, max_length=128)


class PatientSessionRequest(BaseModel):
    patient_id: str | None = Field(None, max_length=64)


class TokenResponse(BaseModel):
    access_token: str
    token_type: Literal["bearer"] = "bearer"
    role: Literal["patient", "doctor", "admin"]
    user_id: str
    expires_in: int


class AuthMeResponse(BaseModel):
    user_id: str
    role: Literal["patient", "doctor", "admin"]
    exp: int


class HealthResponse(BaseModel):
    status: str
    version: str
    env: str
    tracing_enabled: bool
    llm_configured: bool = False
    timestamp: datetime


class SessionHistory(BaseModel):
    session_id: str
    messages: list[dict[str, Any]]
    created_at: datetime | None = None


class ChatSessionSummary(BaseModel):
    session_id: str
    title: str
    patient_id: str | None = None
    last_risk: RiskLevel = RiskLevel.LOW
    created_at: str | None = None
    updated_at: str | None = None


class ChatSessionsResponse(BaseModel):
    sessions: list[ChatSessionSummary] = Field(default_factory=list)


class TraceStep(BaseModel):
    node: str
    detail: str
    timestamp: str
    input_summary: str | None = None
    output_summary: str | None = None
    state_diff: dict[str, Any] = Field(default_factory=dict)
    duration_ms: int | None = None
    status: Literal["ok", "blocked", "error", "hitl"] = "ok"


class TraceRecord(BaseModel):
    trace_id: str
    session_id: str
    user_message: str
    agent_path: list[str]
    risk_level: RiskLevel
    requires_hitl: bool
    tool_calls: list[ToolCallInfo]
    guardrails: GuardrailSummary
    steps: list[TraceStep]
    latency_ms: int
    mode: Literal["llm", "rule_fallback"]
    routing_reason: str | None = None
    handoff_summary: dict[str, Any] = Field(default_factory=dict)
    created_at: str


class AgentPerformanceStat(BaseModel):
    agent: str
    label: str
    calls: int = 0
    success_count: int = 0
    error_count: int = 0
    success_rate: float = 0.0
    avg_duration_ms: float = 0.0
    p95_duration_ms: int = 0
    total_duration_ms: int = 0


class MetricsResponse(BaseModel):
    total_requests: int = 0
    overall_success_rate: float = 1.0
    critical_blocked_count: int = 0
    prompt_injection_blocked_count: int = 0
    hitl_escalated_count: int = 0
    pii_redacted_total: int = 0
    tool_calls_total: int = 0
    tool_error_count: int = 0
    tool_error_rate: float = 0.0
    p50_latency_ms: int = 0
    p95_latency_ms: int = 0
    tracing_enabled: bool = False
    langchain_project: str = "hospital-agent-workbench"
    agent_usage: dict[str, int] = Field(default_factory=dict)
    agent_stats: list[AgentPerformanceStat] = Field(default_factory=list)


class TraceExportReport(BaseModel):
    exported_at: str
    version: str = "3.0.0"
    total_traces: int
    filters: dict[str, Any] = Field(default_factory=dict)
    metrics: MetricsResponse
    agent_stats: list[AgentPerformanceStat] = Field(default_factory=list)
    mermaid: str
    traces: list[TraceRecord] = Field(default_factory=list)


class EvalCase(BaseModel):
    id: str
    input: str
    expect_agents: list[str] = Field(default_factory=list)
    expect_tools: list[str] = Field(default_factory=list)
    expect_risk: RiskLevel | None = None
    expect_blocked: bool = False
    expect_hitl: bool | None = None
    tags: list[str] = Field(default_factory=list)


class EvalCaseResult(BaseModel):
    case_id: str
    input: str
    tags: list[str]
    passed: bool
    score: float
    latency_ms: int
    checks: dict[str, bool]
    actual: dict[str, Any]
    expected: dict[str, Any]


class EvalReport(BaseModel):
    run_at: str
    total: int
    passed: int
    pass_rate: float
    metrics: dict[str, float]
    results: list[EvalCaseResult]


DutyStatus = Literal["on_duty", "consulting", "scheduled"]


class DoctorDutyRecord(BaseModel):
    doctor_id: str
    name: str
    title: str
    department: str
    specialty: str
    schedule: str
    duty_status: DutyStatus
    duty_label: str
    consultation_room: str
    available_slots: list[str] = Field(default_factory=list)
    accepts_mdt: bool = True
    updated_at: str


class DoctorScheduleBoardResponse(BaseModel):
    doctors: list[DoctorDutyRecord] = Field(default_factory=list)
    departments: list[str] = Field(default_factory=list)
    refreshed_at: str


class DoctorDutyUpdateRequest(BaseModel):
    duty_status: DutyStatus
    consultation_room: str | None = Field(default=None, max_length=64)

