"use client";

import { useState } from "react";
import type { ChatMessage } from "@/lib/types";
import { cn, formatTime } from "@/lib/utils";
import { AgentPath } from "./AgentPath";
import { RiskBadge } from "./RiskBadge";
import { HitlPanel } from "./HitlPanel";

const HITL_STATUS_LABEL: Record<string, string> = {
  approved: "已批准",
  rejected: "已驳回",
  modified: "已修订重生成",
  expired: "已过期",
};

export function MessageBubble({
  message,
  onHitlDone,
}: {
  message: ChatMessage;
  onHitlDone?: (
    msgId: string,
    status: "approved" | "rejected" | "modified" | "expired",
    reply?: string,
    agentPath?: string[]
  ) => void;
}) {
  const isUser = message.role === "user";
  const [showTools, setShowTools] = useState(false);

  return (
    <div
      className={cn(
        "animate-fade-in flex w-full",
        isUser ? "justify-end" : "justify-start"
      )}
    >
      <div
        className={cn(
          "max-w-[85%] rounded-2xl px-4 py-3 shadow-sm",
          isUser
            ? "rounded-br-md bg-hospital-600 text-white"
            : "rounded-bl-md bg-white text-slate-800 ring-1 ring-slate-200"
        )}
      >
        <div className="whitespace-pre-wrap text-sm leading-relaxed">
          {message.content}
        </div>

        {!isUser && (
          <div className="mt-2 space-y-1 border-t border-slate-100 pt-2">
            <div className="flex flex-wrap items-center gap-2">
              <AgentPath path={message.agent_path} />
              <RiskBadge level={message.risk_level} />
              {typeof message.latency_ms === "number" && (
                <span className="text-[11px] text-slate-400">
                  {message.latency_ms} ms
                </span>
              )}
              {(message.guardrails?.pii_redacted_count || 0) > 0 && (
                <span className="text-[11px] text-emerald-700">
                  已脱敏 {message.guardrails?.pii_redacted_count} 处隐私
                </span>
              )}
              {message.tool_calls && message.tool_calls.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowTools((v) => !v)}
                  className="text-[11px] text-hospital-700 underline-offset-2 hover:underline"
                >
                  工具 {message.tool_calls.map((t) => t.name).join(", ")}{" "}
                  {showTools ? "▲" : "▼"}
                </button>
              )}
            </div>
            {message.routing_reason && (
              <div className="text-[11px] text-slate-500">
                调度说明：{message.routing_reason}
              </div>
            )}
          </div>
        )}

        {!isUser &&
          showTools &&
          message.tool_calls &&
          message.tool_calls.length > 0 && (
            <div className="mt-2 space-y-1.5 rounded-lg bg-slate-50 p-2 text-[11px] text-slate-600">
              {message.tool_calls.map((tc, idx) => (
                <div
                  key={`${tc.name}-${idx}`}
                  className="border-b border-slate-200/70 pb-1 last:border-b-0 last:pb-0"
                >
                  <div className="font-medium text-slate-800">
                    {tc.name}
                    {typeof tc.duration_ms === "number" && (
                      <span className="ml-1 text-slate-400">
                        ({tc.duration_ms}ms · {tc.status || "ok"})
                      </span>
                    )}
                  </div>
                  <div className="text-slate-500">
                    参数：{JSON.stringify(tc.args)}
                  </div>
                  {tc.result && (
                    <div className="mt-0.5 whitespace-pre-wrap text-slate-700">
                      返回：{tc.result}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

        {!isUser &&
          message.requires_hitl &&
          message.hitl_token &&
          message.hitl_status === "pending" &&
          onHitlDone && (
            <HitlPanel
              token={message.hitl_token}
              onDone={(status, reply, agentPath) =>
                onHitlDone(message.id, status, reply, agentPath)
              }
            />
          )}

        {!isUser &&
          message.hitl_status &&
          message.hitl_status !== "pending" && (
            <div className="mt-2 text-[11px] text-slate-500">
              审批状态：
              {HITL_STATUS_LABEL[message.hitl_status] || message.hitl_status}
            </div>
          )}

        <div
          className={cn(
            "mt-1 text-[10px]",
            isUser ? "text-hospital-100" : "text-slate-400"
          )}
        >
          {formatTime(message.created_at)}
        </div>
      </div>
    </div>
  );
}
