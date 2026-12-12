"use client";

import { MessageSquarePlus, MessagesSquare } from "lucide-react";
import type { SessionSummary } from "@/lib/types";
import { cn, formatTime } from "@/lib/utils";

export function SessionSidebar({
  sessions,
  activeId,
  onSelect,
  onNew,
}: {
  sessions: SessionSummary[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  return (
    <aside className="flex h-full w-full flex-col border-r border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
          <MessagesSquare className="h-4 w-4 text-hospital-600" />
          会话
        </div>
        <button
          type="button"
          onClick={onNew}
          className="inline-flex items-center gap-1 rounded-lg bg-hospital-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-hospital-700"
        >
          <MessageSquarePlus className="h-3.5 w-3.5" />
          新会话
        </button>
      </div>
      <div className="chat-scroll flex-1 overflow-y-auto p-2">
        {sessions.length === 0 && (
          <p className="px-2 py-6 text-center text-xs text-slate-400">
            还没有会话，发一条消息开始
          </p>
        )}
        <ul className="space-y-1">
          {sessions.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => onSelect(s.id)}
                className={cn(
                  "w-full rounded-xl px-3 py-2.5 text-left transition",
                  activeId === s.id
                    ? "bg-hospital-50 ring-1 ring-hospital-100"
                    : "hover:bg-slate-50"
                )}
              >
                <div className="truncate text-sm font-medium text-slate-800">{s.title}</div>
                <div className="mt-0.5 text-[11px] text-slate-400">
                  {formatTime(s.updated_at)} · {s.id.slice(0, 8)}
                </div>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}
