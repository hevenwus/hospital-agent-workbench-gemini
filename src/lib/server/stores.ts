import type { RiskLevel, TraceRecord } from "@/lib/types";

export interface PendingHitlRecord {
  token: string;
  session_id: string;
  message: string;
  draft_reply: string;
  agent_path: string[];
  risk_level: RiskLevel;
  created_at: string;
  status: "pending" | "approved" | "rejected" | "modified";
  doctor_id?: string | null;
  note?: string | null;
}

export interface SessionMessageRecord {
  type: "human" | "ai" | "system";
  content: string;
  timestamp?: string;
}

const globalForStores = globalThis as unknown as {
  __hospitalHitlMemory?: Map<string, PendingHitlRecord>;
  __hospitalSessionMemory?: Map<string, SessionMessageRecord[]>;
  __hospitalTraceMemory?: TraceRecord[];
};

const hitlMap =
  globalForStores.__hospitalHitlMemory ??
  new Map<string, PendingHitlRecord>();
globalForStores.__hospitalHitlMemory = hitlMap;

const sessionMap =
  globalForStores.__hospitalSessionMemory ??
  new Map<string, SessionMessageRecord[]>();
globalForStores.__hospitalSessionMemory = sessionMap;

const traceList = globalForStores.__hospitalTraceMemory ?? [];
globalForStores.__hospitalTraceMemory = traceList;

export const hitlStore = {
  savePending(params: {
    token: string;
    sessionId: string;
    message: string;
    draftReply: string;
    agentPath: string[];
    riskLevel: RiskLevel;
  }) {
    hitlMap.set(params.token, {
      token: params.token,
      session_id: params.sessionId,
      message: params.message,
      draft_reply: params.draftReply,
      agent_path: params.agentPath,
      risk_level: params.riskLevel,
      created_at: new Date().toISOString(),
      status: "pending",
    });
  },

  popPending(token: string): PendingHitlRecord | null {
    const rec = hitlMap.get(token);
    if (!rec || rec.status !== "pending") return null;
    hitlMap.delete(token);
    return rec;
  },

  resolve(
    token: string,
    params: {
      status: "approved" | "rejected" | "modified";
      doctor_id: string;
      note?: string | null;
    }
  ) {
    const existing = hitlMap.get(token);
    if (existing) {
      existing.status = params.status;
      existing.doctor_id = params.doctor_id;
      existing.note = params.note ?? null;
    }
  },
};

export const sessionStore = {
  appendMessages(sessionId: string, messages: SessionMessageRecord[]) {
    const current = sessionMap.get(sessionId) ?? [];
    const stamped = messages.map((m) => ({
      ...m,
      timestamp: m.timestamp || new Date().toISOString(),
    }));
    current.push(...stamped);
    sessionMap.set(sessionId, current);
  },

  updateLastAiMessage(sessionId: string, newContent: string) {
    const current = sessionMap.get(sessionId);
    if (!current) return;
    for (let i = current.length - 1; i >= 0; i--) {
      if (current[i].type === "ai") {
        current[i].content = newContent;
        return;
      }
    }
  },

  getMessages(sessionId: string): SessionMessageRecord[] {
    return sessionMap.get(sessionId) ?? [];
  },

  listSessionIds(): string[] {
    return Array.from(sessionMap.keys());
  },
};

export const traceStore = {
  add(trace: TraceRecord) {
    traceList.unshift(trace);
    if (traceList.length > 50) {
      traceList.length = 50;
    }
  },

  list(limit = 20): TraceRecord[] {
    return traceList.slice(0, limit);
  },
};
