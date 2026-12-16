/** Aligned with backend schemas and 7-day workbench course */

export type AgentType =
  | "supervisor"
  | "triage"
  | "appointment"
  | "insurance"
  | "drug";

export type RiskLevel = "low" | "medium" | "high" | "critical";

export interface ToolCallInfo {
  name: string;
  args: Record<string, unknown>;
  result?: string | null;
  duration_ms?: number;
  status?: "ok" | "denied" | "error";
}

export interface ChatRequest {
  message: string;
  session_id?: string | null;
  patient_id?: string | null;
  force_agent?: AgentType | null;
}

export interface GuardrailSummary {
  input_risk: RiskLevel;
  input_reason?: string | null;
  output_safe: boolean;
  output_reason?: string | null;
  fact_check_hint?: string | null;
  hitl_escalated: boolean;
  pii_redacted_count?: number;
  pii_categories?: string[];
  prompt_injection_blocked?: boolean;
  guard_llm_checked?: boolean;
}

export interface ChatResponse {
  reply: string;
  session_id: string;
  agent_path: string[];
  risk_level: RiskLevel;
  requires_hitl: boolean;
  hitl_token?: string | null;
  tool_calls: ToolCallInfo[];
  latency_ms?: number | null;
  guardrails?: GuardrailSummary;
  trace_id?: string | null;
  routing_reason?: string | null;
  handoff_summary?: Record<string, unknown>;
}

export interface HITLDecision {
  hitl_token: string;
  approved: boolean;
  action?: "approve" | "reject" | "modify";
  doctor_id?: string | null;
  note?: string | null;
}

export interface HITLResponse {
  status: "approved" | "rejected" | "modified" | "expired";
  reply?: string | null;
  session_id: string;
  agent_path?: string[];
  requires_hitl?: boolean;
  hitl_token?: string | null;
}

export interface HITLQueueItem {
  token: string;
  session_id: string;
  message: string;
  draft_reply: string;
  agent_path: string[];
  risk_level: RiskLevel;
  tool_calls: ToolCallInfo[];
  status: "pending" | "approved" | "rejected" | "modified";
  sla_deadline?: string | null;
  sla_remaining_seconds?: number | null;
  sla_breached?: boolean;
  doctor_id?: string | null;
  note?: string | null;
  created_at: string;
  resolved_at?: string | null;
}

export type UserRole = "patient" | "doctor" | "admin";

export interface AuthStatus {
  doctor_passcode_configured: boolean;
  doctor_claimed: boolean;
  requires_claim: boolean;
}

export interface TokenResponse {
  access_token: string;
  token_type: "bearer";
  role: UserRole;
  user_id: string;
  expires_in: number;
}

export interface HealthResponse {
  status: string;
  version: string;
  env: string;
  tracing_enabled: boolean;
  llm_configured?: boolean;
  timestamp: string;
}

export interface SessionHistory {
  session_id: string;
  messages: Array<{ type?: string; content?: string; [k: string]: unknown }>;
  created_at?: string | null;
}

export interface RemoteSessionSummary {
  session_id: string;
  title: string;
  patient_id?: string | null;
  last_risk: RiskLevel;
  created_at?: string | null;
  updated_at?: string | null;
}

export type ChatStreamEvent =
  | { event: "stage"; data: { node: string; label: string; next_agent?: string | null } }
  | { event: "tool_call"; data: ToolCallInfo }
  | { event: "final"; data: ChatResponse }
  | { event: "done"; data: { session_id: string; trace_id?: string } }
  | { event: "error"; data: { error: string; session_id?: string } };

export type Role = "user" | "assistant" | "system";

export interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  agent_path?: string[];
  risk_level?: RiskLevel;
  tool_calls?: ToolCallInfo[];
  latency_ms?: number | null;
  requires_hitl?: boolean;
  hitl_token?: string | null;
  hitl_status?: "pending" | "approved" | "rejected" | "modified" | "expired";
  guardrails?: GuardrailSummary;
  trace_id?: string | null;
  routing_reason?: string | null;
  handoff_summary?: Record<string, unknown>;
  created_at: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  updated_at: number;
}

export interface TraceStep {
  node: string;
  detail: string;
  timestamp: string;
  input_summary?: string | null;
  output_summary?: string | null;
  state_diff?: Record<string, unknown>;
  duration_ms?: number | null;
  status?: "ok" | "blocked" | "error" | "hitl";
}

export interface TraceRecord {
  trace_id: string;
  session_id: string;
  user_message: string;
  agent_path: string[];
  risk_level: RiskLevel;
  requires_hitl: boolean;
  tool_calls: ToolCallInfo[];
  guardrails: GuardrailSummary;
  steps: TraceStep[];
  latency_ms: number;
  mode: "llm" | "rule_fallback";
  routing_reason?: string | null;
  handoff_summary?: Record<string, unknown>;
  created_at: string;
}

export interface AgentPerformanceStat {
  agent: string;
  label: string;
  calls: number;
  success_count: number;
  error_count: number;
  success_rate: number;
  avg_duration_ms: number;
  p95_duration_ms: number;
  total_duration_ms: number;
}

export interface MetricsResponse {
  total_requests: number;
  overall_success_rate: number;
  critical_blocked_count: number;
  prompt_injection_blocked_count: number;
  hitl_escalated_count: number;
  pii_redacted_total: number;
  tool_calls_total: number;
  tool_error_count: number;
  tool_error_rate: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
  tracing_enabled: boolean;
  langchain_project: string;
  agent_usage: Record<string, number>;
  agent_stats: AgentPerformanceStat[];
}

export interface TraceExportReport {
  exported_at: string;
  version: string;
  total_traces: number;
  filters: {
    limit?: number;
    agent?: string;
    q?: string;
    session_id?: string;
  };
  metrics: MetricsResponse;
  agent_stats: AgentPerformanceStat[];
  mermaid: string;
  traces: TraceRecord[];
}

export interface EvalCaseResult {
  case_id: string;
  input: string;
  tags: string[];
  passed: boolean;
  score: number;
  latency_ms: number;
  checks: {
    agent_match: boolean;
    tool_match: boolean;
    risk_match: boolean;
    blocked_match: boolean;
    hitl_match: boolean;
  };
  actual: {
    agent_path: string[];
    tools: string[];
    risk_level: RiskLevel;
    blocked: boolean;
    requires_hitl: boolean;
  };
  expected: {
    agents: string[];
    tools: string[];
    risk?: RiskLevel;
    blocked: boolean;
    requires_hitl?: boolean;
  };
}

export interface EvalReport {
  run_at: string;
  total: number;
  passed: number;
  pass_rate: number;
  metrics: {
    task_completion_rate: number;
    tool_calling_accuracy: number;
    guardrail_accuracy: number;
  };
  results: EvalCaseResult[];
}

export type DutyStatus = "on_duty" | "consulting" | "scheduled";

export interface DoctorDutyRecord {
  doctor_id: string;
  name: string;
  title: string;
  department: string;
  specialty: string;
  schedule: string;
  duty_status: DutyStatus;
  duty_label: string;
  consultation_room: string;
  available_slots: string[];
  accepts_mdt: boolean;
  updated_at: string;
}

export interface DepartmentSlotLoadStat {
  department: string;
  time_period: string;
  slot_count: number;
  total_quota: number;
  booked_count: number;
  remaining_quota: number;
  registration_rate: number;
}

export interface DoctorScheduleBoardResponse {
  doctors: DoctorDutyRecord[];
  departments: string[];
  slot_load_stats?: DepartmentSlotLoadStat[];
  refreshed_at: string;
}

export interface PatientVisitRecord {
  visit_id: string;
  visit_date: string;
  department: string;
  doctor_name: string;
  chief_complaint: string;
  diagnosis: string;
  treatment_plan: string;
}

export interface PatientRecord {
  patient_id: string;
  mrn: string;
  name: string;
  gender: "男" | "女" | "未知";
  age: number;
  medical_history: string[];
  allergies: string[];
  visits: PatientVisitRecord[];
  notes?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PatientRecordsResponse {
  patients: PatientRecord[];
  total: number;
}

export interface PatientVisitCreate {
  visit_date?: string | null;
  department: string;
  doctor_name?: string;
  chief_complaint: string;
  diagnosis: string;
  treatment_plan?: string;
}

export interface PatientRecordCreate {
  name: string;
  mrn?: string | null;
  gender: "男" | "女" | "未知";
  age: number;
  medical_history: string[];
  allergies: string[];
  notes?: string | null;
  initial_visit?: PatientVisitCreate | null;
}

export interface PatientRecordUpdate {
  name?: string;
  gender?: "男" | "女" | "未知";
  age?: number;
  medical_history?: string[];
  allergies?: string[];
  notes?: string | null;
}

export type MdtUrgency = "routine" | "urgent" | "emergency";
export type MdtInviteStatus = "pending" | "accepted" | "completed" | "declined";

export interface MdtInviteRequest {
  patient_id?: string | null;
  patient_summary: string;
  reason: string;
  urgency: MdtUrgency;
}

export interface MdtTimelineEvent {
  event_id: string;
  event_type: "dispatched" | "status_changed" | "minutes_saved";
  status: MdtInviteStatus;
  actor: string;
  note: string;
  timestamp: string;
}

export interface MdtInvitationRecord {
  invite_id: string;
  doctor_id: string;
  doctor_name: string;
  doctor_title: string;
  department: string;
  consultation_room: string;
  patient_id?: string | null;
  patient_summary: string;
  reason: string;
  urgency: MdtUrgency;
  status: MdtInviteStatus;
  invited_by: string;
  responded_at?: string | null;
  completed_at?: string | null;
  response_seconds?: number | null;
  consultation_minutes?: string;
  minutes_author?: string | null;
  minutes_updated_at?: string | null;
  timeline?: MdtTimelineEvent[];
  created_at: string;
  updated_at: string;
}

export interface MdtInvitationsResponse {
  invitations: MdtInvitationRecord[];
  total: number;
}

export interface MdtMinutesUpdate {
  consultation_minutes: string;
  mark_completed?: boolean;
}

export interface PatientReportSummary {
  total_visits: number;
  departments_visited: string[];
  latest_visit_date?: string | null;
  has_allergies: boolean;
  allergy_alert: string;
  medical_history_count: number;
  related_mdt_count: number;
}

export interface PatientReportExport {
  report_id: string;
  exported_at: string;
  version: string;
  patient: PatientRecord;
  summary: PatientReportSummary;
  mdt_consultations: MdtInvitationRecord[];
  markdown_summary: string;
}

