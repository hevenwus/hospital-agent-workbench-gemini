"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarClock,
  ClipboardList,
  FlaskConical,
  Hospital,
  MessagesSquare,
  Stethoscope,
} from "lucide-react";
import { ChatPanel } from "@/components/ChatPanel";
import { DoctorDutyBoard } from "@/components/DoctorDutyBoard";
import { HealthStatus } from "@/components/HealthStatus";
import { PatientRecordsPanel } from "@/components/PatientRecordsPanel";
import { SessionSidebar } from "@/components/SessionSidebar";
import { WorkbenchToolsModal } from "@/components/WorkbenchToolsModal";
import { getSession, listSessions } from "@/lib/api";
import type {
  ChatMessage,
  DoctorDutyRecord,
  PatientRecord,
  SessionSummary,
} from "@/lib/types";
import { cn, uid } from "@/lib/utils";

type Store = Record<string, ChatMessage[]>;

const STORAGE_KEY = "hospital_workbench_state_v1";

export default function HomePage() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [store, setStore] = useState<Store>({});
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [leftTab, setLeftTab] = useState<"sessions" | "records">("sessions");
  const [activePatient, setActivePatient] = useState<PatientRecord | null>(null);
  const [dutyBoardOpen, setDutyBoardOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [externalDraft, setExternalDraft] = useState<{
    id: string;
    text: string;
    autoSend?: boolean;
  } | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined" && window.innerWidth >= 1280) {
      setDutyBoardOpen(true);
    }
  }, []);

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

  const triageMatch = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.role !== "assistant" || !m.handoff_summary) continue;
      const dept =
        typeof m.handoff_summary.recommended_department === "string"
          ? m.handoff_summary.recommended_department
          : null;
      const doctor =
        typeof m.handoff_summary.recommended_doctor === "string"
          ? m.handoff_summary.recommended_doctor
          : null;
      if (dept || doctor) {
        return { department: dept, doctor };
      }
    }
    return { department: null, doctor: null };
  }, [messages]);

  const handleSelectDoctorFromBoard = useCallback((doc: DoctorDutyRecord) => {
    setExternalDraft({
      id: uid("draft"),
      text: `我想咨询并预约${doc.department}的${doc.name}（${doc.title}，${doc.consultation_room}），请结合我的情况确认是否对症及当前可约号源。`,
      autoSend: true,
    });
    if (typeof window !== "undefined" && window.innerWidth < 1280) {
      setDutyBoardOpen(false);
    }
  }, []);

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
          <button
            type="button"
            onClick={() => setDutyBoardOpen((v) => !v)}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
              dutyBoardOpen
                ? "border-hospital-500 bg-hospital-50 text-hospital-700"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            )}
          >
            <CalendarClock className="h-3.5 w-3.5 text-hospital-600" />
            <span className="hidden sm:inline">值班排班看板</span>
          </button>
          <Link
            href="/doctor"
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-orange-200 bg-orange-50 px-2.5 py-1.5 text-xs font-medium text-orange-800 hover:bg-orange-100"
          >
            <Stethoscope className="h-3.5 w-3.5 text-orange-600" />
            <span className="hidden sm:inline">医生审方台</span>
          </Link>
          <button
            type="button"
            onClick={() => setToolsOpen(true)}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <FlaskConical className="h-3.5 w-3.5 text-hospital-600" />
            <span className="hidden sm:inline">Eval &amp; 链路</span>
          </button>
          <HealthStatus />
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1">
        <div
          className={`${
            sidebarOpen ? "flex" : "hidden"
          } w-72 shrink-0 flex-col border-r border-slate-200 bg-white lg:flex xl:w-80`}
        >
          <div
            role="tablist"
            aria-label="左侧工作台模块切换"
            className="grid shrink-0 grid-cols-2 gap-1 border-b border-slate-200 bg-slate-50/70 p-1.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={leftTab === "sessions"}
              onClick={() => setLeftTab("sessions")}
              className={cn(
                "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors",
                leftTab === "sessions"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              )}
            >
              <MessagesSquare className="h-3.5 w-3.5 text-hospital-600" />
              问诊会话
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={leftTab === "records"}
              onClick={() => setLeftTab("records")}
              className={cn(
                "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors",
                leftTab === "records"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              )}
            >
              <ClipboardList className="h-3.5 w-3.5 text-hospital-600" />
              病历档案
            </button>
          </div>

          <div className="min-h-0 flex-1">
            {leftTab === "sessions" ? (
              <SessionSidebar
                sessions={sessions}
                activeId={activeId}
                onSelect={(id) => void handleSelectSession(id)}
                onNew={onNew}
              />
            ) : (
              <PatientRecordsPanel
                activePatientId={activePatient?.patient_id || null}
                onSelectPatient={(p) => setActivePatient(p)}
                onLinkToChat={(p) => {
                  setActivePatient(p);
                  if (typeof window !== "undefined" && window.innerWidth < 1024) {
                    setSidebarOpen(false);
                  }
                }}
              />
            )}
          </div>
        </div>
        <main className="min-w-0 flex-1">
          <ChatPanel
            sessionId={activeId}
            messages={messages}
            onMessagesChange={onMessagesChange}
            onSessionMeta={onSessionMeta}
            externalDraft={externalDraft}
            onConsumeExternalDraft={() => setExternalDraft(null)}
            activePatient={activePatient}
            onClearActivePatient={() => setActivePatient(null)}
          />
        </main>
        {dutyBoardOpen && (
          <aside className="fixed inset-y-14 right-0 z-30 w-full max-w-sm border-l border-slate-200 bg-white shadow-xl xl:static xl:z-auto xl:w-96 xl:max-w-none xl:shrink-0 xl:shadow-none">
            <DoctorDutyBoard
              compact
              recommendedDepartment={triageMatch.department}
              recommendedDoctor={triageMatch.doctor}
              activePatient={activePatient}
              onSelectDoctor={handleSelectDoctorFromBoard}
            />
          </aside>
        )}
      </div>

      <WorkbenchToolsModal
        open={toolsOpen}
        onClose={() => setToolsOpen(false)}
      />
    </div>
  );
}
