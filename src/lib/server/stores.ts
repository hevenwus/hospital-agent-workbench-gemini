export interface PendingHitlRecord {
  token: string;
  session_id: string;
  message: string;
  draft_reply: string;
  created_at: string;
  status: "pending" | "approved" | "rejected";
  doctor_id?: string | null;
  note?: string | null;
}

export interface SessionMessageRecord {
  type: string;
  content: string;
}

const globalForStores = globalThis as unknown as {
  __hospitalHitlMemory?: Map<string, PendingHitlRecord>;
  __hospitalSessionMemory?: Map<string, SessionMessageRecord[]>;
};

const hitlMap =
  globalForStores.__hospitalHitlMemory ??
  new Map<string, PendingHitlRecord>();
globalForStores.__hospitalHitlMemory = hitlMap;

const sessionMap =
  globalForStores.__hospitalSessionMemory ??
  new Map<string, SessionMessageRecord[]>();
globalForStores.__hospitalSessionMemory = sessionMap;

export const hitlStore = {
  savePending(
    token: string,
    sessionId: string,
    message: string,
    draftReply: string
  ) {
    hitlMap.set(token, {
      token,
      session_id: sessionId,
      message,
      draft_reply: draftReply,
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
    params: { approved: boolean; doctor_id: string; note?: string | null }
  ) {
    const existing = hitlMap.get(token);
    if (existing) {
      existing.status = params.approved ? "approved" : "rejected";
      existing.doctor_id = params.doctor_id;
      existing.note = params.note ?? null;
    }
  },
};

export const sessionStore = {
  appendMessages(sessionId: string, messages: SessionMessageRecord[]) {
    const current = sessionMap.get(sessionId) ?? [];
    current.push(...messages);
    sessionMap.set(sessionId, current);
  },

  getMessages(sessionId: string): SessionMessageRecord[] {
    return sessionMap.get(sessionId) ?? [];
  },
};
