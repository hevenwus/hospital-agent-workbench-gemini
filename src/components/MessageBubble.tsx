"use client";

import type { ChatMessage } from "@/lib/types";
import { cn, formatTime } from "@/lib/utils";
import { AgentPath } from "./AgentPath";
import { RiskBadge } from "./RiskBadge";
import { HitlPanel } from "./HitlPanel";

export function MessageBubble({
  message,
  onHitlDone,
}: {
  message: ChatMessage;
  onHitlDone?: (
    msgId: string,
    status: "approved" | "rejected" | "expired",
    reply?: string
  ) => void;
}) {
  const isUser = message.role === "user";

  return (
    <div className={cn("animate-fade-in flex w-full", isUser ? "justify-end" : "justify-start")}>
      <div
        className={cn(
          "max-w-[85%] rounded-2xl px-4 py-3 shadow-sm",
          isUser
            ? "bg-hospital-600 text-white rounded-br-md"
            : "bg-white text-slate-800 ring-1 ring-slate-200 rounded-bl-md"
        )}
      >
        <div className="whitespace-pre-wrap text-sm leading-relaxed">{message.content}</div>

        {!isUser && (
          <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2">
            <AgentPath path={message.agent_path} />
            <RiskBadge level={message.risk_level} />
            {typeof message.latency_ms === "number" && (
              <span className="text-[11px] text-slate-400">{message.latency_ms} ms</span>
            )}
            {message.tool_calls && message.tool_calls.length > 0 && (
              <span className="text-[11px] text-slate-400">
                工具 {message.tool_calls.map((t) => t.name).join(", ")}
              </span>
            )}
          </div>
        )}

        {!isUser &&
          message.requires_hitl &&
          message.hitl_token &&
          message.hitl_status === "pending" &&
          onHitlDone && (
            <HitlPanel
              token={message.hitl_token}
              onDone={(status, reply) => onHitlDone(message.id, status, reply)}
            />
          )}

        {!isUser && message.hitl_status && message.hitl_status !== "pending" && (
          <div className="mt-2 text-[11px] text-slate-500">审批状态：{message.hitl_status}</div>
        )}

        <div className={cn("mt-1 text-[10px]", isUser ? "text-hospital-100" : "text-slate-400")}>
          {formatTime(message.created_at)}
        </div>
      </div>
    </div>
  );
}
