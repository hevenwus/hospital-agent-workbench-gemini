import type {
  ChatRequest,
  ChatResponse,
  EvalReport,
  HealthResponse,
  HITLDecision,
  HITLResponse,
  SessionHistory,
  TraceRecord,
} from "./types";

function baseUrl() {
  const raw = process.env.NEXT_PUBLIC_API_BASE?.trim();
  if (!raw) return "/backend";
  return raw.replace(/\/$/, "");
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${baseUrl()}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = await res.json();
      detail = body?.detail || JSON.stringify(body);
    } catch {
      /* ignore */
    }
    throw new Error(`API ${res.status}: ${detail}`);
  }
  return res.json() as Promise<T>;
}

export function getHealth() {
  return request<HealthResponse>("/api/v1/health");
}

export function postChat(body: ChatRequest) {
  return request<ChatResponse>("/api/v1/chat", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function postHitl(body: HITLDecision) {
  return request<HITLResponse>("/api/v1/hitl/decide", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function getSession(sessionId: string) {
  return request<SessionHistory>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}`
  );
}

export function runEval() {
  return request<EvalReport>("/api/v1/eval", { method: "POST" });
}

export function getTraces() {
  return request<{ traces: TraceRecord[]; mermaid: string }>("/api/v1/traces");
}
