import type {
  AuthStatus,
  ChatRequest,
  ChatResponse,
  ChatStreamEvent,
  DoctorDutyRecord,
  DoctorScheduleBoardResponse,
  DutyStatus,
  EvalReport,
  HealthResponse,
  HITLDecision,
  HITLQueueItem,
  HITLResponse,
  MdtInvitationRecord,
  MdtInvitationsResponse,
  MdtInviteRequest,
  MdtInviteStatus,
  MdtMinutesUpdate,
  MetricsResponse,
  PatientRecord,
  PatientRecordCreate,
  PatientRecordsResponse,
  PatientRecordUpdate,
  PatientReportExport,
  PatientVisitCreate,
  RemoteSessionSummary,
  SessionHistory,
  TokenResponse,
  TraceExportReport,
  TraceRecord,
} from "./types";

function baseUrl() {
  const raw = process.env.NEXT_PUBLIC_API_BASE?.trim();
  if (!raw) return "/backend";
  return raw.replace(/\/$/, "");
}

let _activeBearerToken: string | null = null;

export function setApiAuthToken(token: string | null) {
  _activeBearerToken = token;
}

async function request<T>(
  path: string,
  init?: RequestInit,
  bearerToken?: string | null
): Promise<T> {
  const url = `${baseUrl()}${path}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((init?.headers as Record<string, string>) || {}),
  };
  const resolvedToken = bearerToken ?? _activeBearerToken;
  if (resolvedToken) {
    headers["Authorization"] = `Bearer ${resolvedToken}`;
  }
  const res = await fetch(url, {
    ...init,
    headers,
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

export function getAuthStatus() {
  return request<AuthStatus>("/api/v1/auth/status");
}

export function claimDoctorPasscode(doctorId: string, passcode: string) {
  return request<TokenResponse>("/api/v1/auth/doctor/claim", {
    method: "POST",
    body: JSON.stringify({ doctor_id: doctorId, passcode }),
  });
}

export function loginDoctor(doctorId: string, passcode: string) {
  return request<TokenResponse>("/api/v1/auth/doctor/login", {
    method: "POST",
    body: JSON.stringify({ doctor_id: doctorId, passcode }),
  });
}

export function logoutSession(token?: string | null) {
  return request<{ status: string; user_id: string }>(
    "/api/v1/auth/logout",
    { method: "POST" },
    token
  );
}

export function createPatientSession(patientId?: string) {
  return request<TokenResponse>("/api/v1/auth/patient/session", {
    method: "POST",
    body: JSON.stringify({ patient_id: patientId || null }),
  });
}

export function postChat(body: ChatRequest) {
  return request<ChatResponse>("/api/v1/chat", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function postChatStream(
  body: ChatRequest,
  onEvent?: (event: ChatStreamEvent) => void
): Promise<ChatResponse> {
  const url = `${baseUrl()}/api/v1/chat/stream`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    let detail = res.statusText;
    try {
      const errBody = await res.json();
      detail = errBody?.detail || JSON.stringify(errBody);
    } catch {
      /* ignore */
    }
    throw new Error(`API ${res.status}: ${detail}`);
  }

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream") || !res.body) {
    return postChat(body);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let finalResponse: ChatResponse | null = null;

  const processBlock = (block: string) => {
    const lines = block.split(/\r?\n/);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n");
    try {
      const parsed = JSON.parse(rawData);
      const ev = { event: eventName, data: parsed } as ChatStreamEvent;
      onEvent?.(ev);
      if (eventName === "final") {
        finalResponse = parsed as ChatResponse;
      } else if (eventName === "error") {
        throw new Error(parsed?.error || "流式请求失败");
      }
    } catch (e) {
      if (e instanceof Error && eventName === "error") throw e;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop() || "";
    for (const part of parts) {
      if (part.trim()) processBlock(part);
    }
  }
  if (buffer.trim()) processBlock(buffer);

  if (!finalResponse) {
    return postChat(body);
  }
  return finalResponse;
}

export function getHitlPending(token: string) {
  return request<{ items: HITLQueueItem[] }>("/api/v1/hitl/pending", {}, token);
}

export function getHitlHistory(token: string) {
  return request<{ items: HITLQueueItem[] }>("/api/v1/hitl/history", {}, token);
}

export function getHitlSessionEvidence(sessionId: string, token: string) {
  return request<{
    session_id: string;
    messages: Array<{ type?: string; content?: string }>;
    traces: TraceRecord[];
  }>(`/api/v1/hitl/session/${encodeURIComponent(sessionId)}`, {}, token);
}

export function postHitl(body: HITLDecision, token: string) {
  return request<HITLResponse>(
    "/api/v1/hitl/decide",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    token
  );
}

export function listSessions() {
  return request<{ sessions: RemoteSessionSummary[] }>("/api/v1/sessions");
}

export function getSession(sessionId: string) {
  return request<SessionHistory>(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}`
  );
}

export function runEval() {
  return request<EvalReport>("/api/v1/eval", { method: "POST" });
}

export function getTraces(limit = 50) {
  return request<{ traces: TraceRecord[]; mermaid: string }>(
    `/api/v1/traces?limit=${encodeURIComponent(String(limit))}`
  );
}

export function exportTracesReport(params?: {
  limit?: number;
  agent?: string;
  q?: string;
  session_id?: string;
}) {
  const qs = new URLSearchParams();
  if (params?.limit) qs.set("limit", String(params.limit));
  if (params?.agent && params.agent !== "all") qs.set("agent", params.agent);
  if (params?.q?.trim()) qs.set("q", params.q.trim());
  if (params?.session_id?.trim()) qs.set("session_id", params.session_id.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request<TraceExportReport>(`/api/v1/traces/export${suffix}`);
}

export function getMetrics() {
  return request<MetricsResponse>("/api/v1/metrics");
}

export function getDoctorSchedules(params?: {
  department?: string;
  status?: string;
}) {
  const qs = new URLSearchParams();
  if (params?.department && params.department !== "all") {
    qs.set("department", params.department);
  }
  if (params?.status && params.status !== "all") {
    qs.set("status", params.status);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request<DoctorScheduleBoardResponse>(`/api/v1/doctors/schedules${suffix}`);
}

export function updateDoctorDutyStatus(
  doctorId: string,
  body: { duty_status: DutyStatus; consultation_room?: string | null },
  token: string
) {
  return request<DoctorDutyRecord>(
    `/api/v1/doctors/${encodeURIComponent(doctorId)}/status`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
    token
  );
}

export function listPatients(q?: string, limit = 100) {
  const qs = new URLSearchParams();
  if (q && q.trim()) qs.set("q", q.trim());
  qs.set("limit", String(limit));
  return request<PatientRecordsResponse>(`/api/v1/patients?${qs.toString()}`);
}

export function createPatient(body: PatientRecordCreate) {
  return request<PatientRecord>("/api/v1/patients", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updatePatient(patientId: string, body: PatientRecordUpdate) {
  return request<PatientRecord>(
    `/api/v1/patients/${encodeURIComponent(patientId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    }
  );
}

export function addPatientVisit(patientId: string, body: PatientVisitCreate) {
  return request<PatientRecord>(
    `/api/v1/patients/${encodeURIComponent(patientId)}/visits`,
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
}

export function exportPatientReport(patientId: string) {
  return request<PatientReportExport>(
    `/api/v1/patients/${encodeURIComponent(patientId)}/export?format=json`
  );
}

export function listMdtInvitations(params?: {
  doctor_id?: string;
  status?: string;
  limit?: number;
}) {
  const qs = new URLSearchParams();
  if (params?.doctor_id) qs.set("doctor_id", params.doctor_id);
  if (params?.status && params.status !== "all") qs.set("status", params.status);
  if (params?.limit) qs.set("limit", String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return request<MdtInvitationsResponse>(`/api/v1/mdt/invitations${suffix}`);
}

export function sendMdtInvitation(
  doctorId: string,
  body: MdtInviteRequest,
  token?: string | null
) {
  return request<MdtInvitationRecord>(
    `/api/v1/doctors/${encodeURIComponent(doctorId)}/mdt-invite`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    token
  );
}

export function updateMdtInvitationStatus(
  inviteId: string,
  status: MdtInviteStatus,
  token: string,
  note?: string | null
) {
  return request<MdtInvitationRecord>(
    `/api/v1/mdt/invitations/${encodeURIComponent(inviteId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ status, ...(note ? { note } : {}) }),
    },
    token
  );
}

export function saveMdtMinutes(
  inviteId: string,
  body: MdtMinutesUpdate,
  token: string
) {
  return request<MdtInvitationRecord>(
    `/api/v1/mdt/invitations/${encodeURIComponent(inviteId)}/minutes`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    token
  );
}

