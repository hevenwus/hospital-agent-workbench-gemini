"use client";

import { useCallback, useState } from "react";
import { Hospital } from "lucide-react";
import { ChatPanel } from "@/components/ChatPanel";
import { HealthStatus } from "@/components/HealthStatus";
import { SessionSidebar } from "@/components/SessionSidebar";
import type { ChatMessage, SessionSummary } from "@/lib/types";

type Store = Record<string, ChatMessage[]>;

export default function HomePage() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [store, setStore] = useState<Store>({});
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);

  const messages = activeId ? store[activeId] || [] : [];

  const onMessagesChange = useCallback((sessionId: string, next: ChatMessage[]) => {
    setStore((prev) => ({ ...prev, [sessionId]: next }));
    setActiveId(sessionId);
  }, []);

  const onSessionMeta = useCallback((meta: SessionSummary) => {
    setSessions((prev) => {
      const rest = prev.filter((s) => s.id !== meta.id);
      return [meta, ...rest];
    });
    setActiveId(meta.id);
  }, []);

  const onNew = () => setActiveId(null);

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4">
        <div className="flex items-center gap-3">
          <button
            type="button"
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 lg:hidden"
            onClick={() => setSidebarOpen((v) => !v)}
            aria-label="切换会话栏"
          >
            ☰
          </button>
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-hospital-600 text-white">
              <Hospital className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-900">医院 Agent 工作台</div>
              <div className="text-[11px] text-slate-400">Supervisor · 护栏 · HITL</div>
            </div>
          </div>
        </div>
        <HealthStatus />
      </header>

      <div className="flex min-h-0 flex-1">
        <div className={`${sidebarOpen ? "block" : "hidden"} w-64 shrink-0 lg:block`}>
          <SessionSidebar
            sessions={sessions}
            activeId={activeId}
            onSelect={setActiveId}
            onNew={onNew}
          />
        </div>
        <main className="min-w-0 flex-1">
          <ChatPanel
            sessionId={activeId}
            messages={messages}
            onMessagesChange={onMessagesChange}
            onSessionMeta={onSessionMeta}
          />
        </main>
      </div>
    </div>
  );
}
