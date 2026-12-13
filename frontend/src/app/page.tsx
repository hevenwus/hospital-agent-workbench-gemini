"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { FlaskConical, Hospital, Stethoscope } from "lucide-react";
import { ChatPanel } from "@/components/ChatPanel";
import { HealthStatus } from "@/components/HealthStatus";
import { SessionSidebar } from "@/components/SessionSidebar";
import { WorkbenchToolsModal } from "@/components/WorkbenchToolsModal";
import { getSession, listSessions } from "@/lib/api";
import type { ChatMessage, SessionSummary } from "@/lib/types";
import { uid } from "@/lib/utils";

type Store = Record<string, ChatMessage[]>;

const STORAGE_KEY = "hospital_workbench_state_v1";

export default function HomePage() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [store, setStore] = useState<Store>({});
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [toolsOpen, setToolsOpen] = useState(false);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          sessions?: SessionSummary[];
          store?: Store;
          activeId?: string | null;
        };
        if (Array.isArray(parsed.sessions)) setSessions(parsed.sessions);
        if (parsed.store && typeof parsed.store === "object") setStore(parsed.store);
        if (parsed.activeId) setActiveId(parsed.activeId);
      }
    } catch {
      /* ignore corrupt localStorage */
    }

    let cancelled = false;
    listSessions()
      .then((res) => {
        if (cancelled || !Array.isArray(res.sessions) || res.sessions.length === 0) {
          return;
        }
        setSessions((prev) => {
          const map = new Map<string, SessionSummary>();
          for (const s of prev) map.set(s.id, s);
          for (const remote of res.sessions) {
            const ts = remote.updated_at ? Date.parse(remote.updated_at) || Date.now() : Date.now();
            if (!map.has(remote.session_id)) {
              map.set(remote.session_id, {
                id: remote.session_id,
                title: remote.title || "历史会话",
                updated_at: ts,
              });
            }
          }
          return Array.from(map.values()).sort((a, b) => b.updated_at - a.updated_at);
        });
      })
      .catch(() => {
        /* backend may not have persisted sessions yet */
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ sessions, store, activeId })
      );
    } catch {
      /* ignore quota errors */
    }
  }, [sessions, store, activeId]);

  const messages = activeId ? store[activeId] || [] : [];

  const onMessagesChange = useCallback(
    (sessionId: string, next: ChatMessage[]) => {
      setStore((prev) => ({ ...prev, [sessionId]: next }));
      setActiveId(sessionId);
    },
    []
  );

  const onSessionMeta = useCallback((meta: SessionSummary) => {
    setSessions((prev) => {
      const rest = prev.filter((s) => s.id !== meta.id);
      return [meta, ...rest];
    });
    setActiveId(meta.id);
  }, []);

  const handleSelectSession = async (id: string) => {
    setActiveId(id);
    if (!store[id] || store[id].length === 0) {
      try {
        const remote = await getSession(id);
        if (remote.messages && remote.messages.length > 0) {
          const hydrated: ChatMessage[] = remote.messages.map((m) => ({
            id: uid("m"),
            role: m.type === "human" ? "user" : "assistant",
            content: String(m.content || ""),
            created_at: Date.now(),
          }));
          setStore((prev) => ({ ...prev, [id]: hydrated }));
        }
      } catch {
        /* ignore if session not on server */
      }
    }
  };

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
              <div className="text-sm font-semibold text-slate-900">
                医院 Agent 工作台
              </div>
              <div className="text-[11px] text-slate-400">
                Supervisor · 5层护栏 · HITL · Eval
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Link
            href="/doctor"
            className="inline-flex items-center gap-1.5 rounded-lg border border-orange-200 bg-orange-50 px-2.5 py-1.5 text-xs font-medium text-orange-800 hover:bg-orange-100"
          >
            <Stethoscope className="h-3.5 w-3.5 text-orange-600" />
            <span className="hidden sm:inline">医生审方台</span>
          </Link>
          <button
            type="button"
            onClick={() => setToolsOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <FlaskConical className="h-3.5 w-3.5 text-hospital-600" />
            <span className="hidden sm:inline">Eval &amp; 链路</span>
          </button>
          <HealthStatus />
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <div
          className={`${sidebarOpen ? "block" : "hidden"} w-64 shrink-0 lg:block`}
        >
          <SessionSidebar
            sessions={sessions}
            activeId={activeId}
            onSelect={(id) => void handleSelectSession(id)}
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

      <WorkbenchToolsModal
        open={toolsOpen}
        onClose={() => setToolsOpen(false)}
      />
    </div>
  );
}
