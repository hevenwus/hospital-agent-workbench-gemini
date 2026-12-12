import type {
  ChatRequest,
  ChatResponse,
  ChatStreamEvent,
  EvalReport,
  HealthResponse,
  HITLDecision,
  HITLResponse,
  RemoteSessionSummary,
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

export function postHitl(body: HITLDecision) {
  return request<HITLResponse>("/api/v1/hitl/decide", {
    method: "POST",
    body: JSON.stringify(body),
  });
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

export function getTraces() {
  return request<{ traces: TraceRecord[]; mermaid: string }>("/api/v1/traces");
}
