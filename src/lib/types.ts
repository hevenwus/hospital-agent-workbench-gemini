/** Aligned with backend app/models/schemas.py */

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
}

export interface ChatRequest {
  message: string;
  session_id?: string | null;
  patient_id?: string | null;
  force_agent?: AgentType | null;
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
}

export interface HITLDecision {
  hitl_token: string;
  approved: boolean;
  doctor_id: string;
  note?: string | null;
}

export interface HITLResponse {
  status: "approved" | "rejected" | "expired";
  reply?: string | null;
  session_id: string;
}

export interface HealthResponse {
  status: string;
  version: string;
  env: string;
  tracing_enabled: boolean;
  timestamp: string;
}

export interface SessionHistory {
  session_id: string;
  messages: Array<{ type?: string; content?: string; [k: string]: unknown }>;
  created_at?: string | null;
}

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
  hitl_status?: "pending" | "approved" | "rejected" | "expired";
  created_at: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  updated_at: number;
}
