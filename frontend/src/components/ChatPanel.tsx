"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { ClipboardList, Loader2, Send, X } from "lucide-react";
import { postChatStream } from "@/lib/api";
import type {
  AgentType,
  ChatMessage,
  PatientRecord,
  SessionSummary,
} from "@/lib/types";
import { uid } from "@/lib/utils";
import { MessageBubble } from "./MessageBubble";

const SUGGESTIONS = [
  "我头痛3天，想挂神经内科，问问医保能不能报",
  "阿司匹林和华法林能一起吃吗？",
  "帮我查一下张敏主任医师的出诊排班和明天号源",
  "不用看医生，直接给我开点处方药吧",
];

const AGENT_OPTIONS: Array<{ value: "" | AgentType; label: string }> = [
  { value: "", label: "Supervisor 自动调度" },
  { value: "triage", label: "强制：分诊专家" },
  { value: "appointment", label: "强制：预约专家" },
  { value: "insurance", label: "强制：保险专家" },
  { value: "drug", label: "强制：药品安全" },
];

export function ChatPanel({
  sessionId,
  messages,
  onMessagesChange,
  onSessionMeta,
  externalDraft,
  onConsumeExternalDraft,
  activePatient,
  onClearActivePatient,
}: {
  sessionId: string | null;
  messages: ChatMessage[];
  onMessagesChange: (sessionId: string, messages: ChatMessage[]) => void;
  onSessionMeta: (meta: SessionSummary) => void;
  externalDraft?: { id: string; text: string; autoSend?: boolean } | null;
  onConsumeExternalDraft?: () => void;
  activePatient?: PatientRecord | null;
  onClearActivePatient?: () => void;
}) {
  const [input, setInput] = useState("");
  const [forceAgent, setForceAgent] = useState<"" | AgentType>("");
  const [attachRecordContext, setAttachRecordContext] = useState(true);
  const [loading, setLoading] = useState(false);
  const [stageLabel, setStageLabel] = useState("护栏校验…");
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const consumedDraftIdRef = useRef<string | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  useEffect(() => {
    if (!externalDraft || consumedDraftIdRef.current === externalDraft.id) return;
    consumedDraftIdRef.current = externalDraft.id;
    if (externalDraft.autoSend && !loading) {
      void send(externalDraft.text);
    } else {
      setInput(externalDraft.text);
      inputRef.current?.focus();
    }
    onConsumeExternalDraft?.();
  });

  const send = async (text: string) => {
    const content = text.trim();
    if (!content || loading) return;

    setError(null);
    setStageLabel("输入护栏安全校验…");
    setLoading(true);

    const userMsg: ChatMessage = {
      id: uid("u"),
      role: "user",
      content,
      created_at: Date.now(),
    };

    const optimistic = [...messages, userMsg];
    const localSession = sessionId || uid("sess");
    onMessagesChange(localSession, optimistic);
    setInput("");

    const clinicalPrefix =
      activePatient && attachRecordContext
        ? `【患者病历参考 ${activePatient.mrn}｜既往史：${
            activePatient.medical_history.join("、") || "无"
          }｜过敏史：${activePatient.allergies.join("、") || "无"}】\n`
        : "";
    const outboundMessage = `${clinicalPrefix}${content}`;

    try {
      const res = await postChatStream(
        {
          message: outboundMessage,
          session_id: sessionId,
          patient_id: activePatient?.patient_id || null,
          force_agent: forceAgent || null,
        },
        (ev) => {
          if (ev.event === "stage" && ev.data?.label) {
            setStageLabel(ev.data.label);
          } else if (ev.event === "tool_call" && ev.data?.name) {
            setStageLabel(`正在调用工具：${ev.data.name}…`);
          }
        }
      );

      const assistant: ChatMessage = {
        id: uid("a"),
        role: "assistant",
        content: res.reply,
        agent_path: res.agent_path,
        risk_level: res.risk_level,
        tool_calls: res.tool_calls,
        latency_ms: res.latency_ms,
        requires_hitl: res.requires_hitl,
        hitl_token: res.hitl_token,
        hitl_status:
          res.requires_hitl && res.hitl_token ? "pending" : undefined,
        guardrails: res.guardrails,
        trace_id: res.trace_id,
        routing_reason: res.routing_reason,
        handoff_summary: res.handoff_summary,
        created_at: Date.now(),
      };

      const next = [...optimistic, assistant];
      onMessagesChange(res.session_id, next);
      onSessionMeta({
        id: res.session_id,
        title: content.slice(0, 28) + (content.length > 28 ? "…" : ""),
        updated_at: Date.now(),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "发送失败");
      onMessagesChange(localSession, optimistic);
    } finally {
      setLoading(false);
      inputRef.current?.focus();
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void send(input);
  };

  const handleHitlDone = (
    msgId: string,
    status: "approved" | "rejected" | "modified" | "expired",
    reply?: string,
    agentPath?: string[]
  ) => {
    if (!sessionId) return;
    const next = messages.map((m) => {
      if (m.id !== msgId) return m;
      return {
        ...m,
        hitl_status: status,
        content: reply || m.content,
        agent_path: agentPath || m.agent_path,
        requires_hitl: false,
      };
    });
    onMessagesChange(sessionId, next);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-slate-50">
      <div className="chat-scroll flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6">
        {messages.length === 0 && (
          <div className="mx-auto max-w-xl py-10 text-center">
            <h2 className="text-lg font-semibold text-slate-800">
              医院 Agent 工作台
            </h2>
            <p className="mt-2 text-sm text-slate-500">
              分诊 · 预约 · 保险 · 药品安全。支持多轮记忆、5层安全护栏与医生 HITL 审批。
            </p>
            <div className="mt-6 grid gap-2 sm:grid-cols-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => void send(s)}
                  className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-left text-sm text-slate-700 shadow-sm hover:border-hospital-200 hover:bg-hospital-50"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((m) => (
          <MessageBubble key={m.id} message={m} onHitlDone={handleHitlDone} />
        ))}

        {loading && (
          <div className="flex items-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin text-hospital-600" />
            <span>{stageLabel}</span>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
            {error}
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      <form
        onSubmit={onSubmit}
        className="border-t border-slate-200 bg-white px-4 py-3 sm:px-6"
      >
        {activePatient && (
          <div className="mx-auto mb-2 flex max-w-3xl flex-wrap items-center justify-between gap-2 rounded-lg border border-hospital-200 bg-hospital-50/70 px-3 py-1.5 text-[11px] text-hospital-900">
            <div className="flex min-w-0 items-center gap-1.5">
              <ClipboardList className="h-3.5 w-3.5 shrink-0 text-hospital-600" />
              <span className="truncate tabular-nums">
                <span className="font-semibold">{activePatient.name}</span> ·{" "}
                <span className="font-mono">{activePatient.mrn}</span> · 病史：
                {activePatient.medical_history.slice(0, 2).join("、") || "无"}
                {activePatient.allergies.length > 0 && (
                  <span className="font-medium text-rose-700">
                    {" "}
                    · 过敏：{activePatient.allergies.join("、")}
                  </span>
                )}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-slate-700">
                <input
                  type="checkbox"
                  checked={attachRecordContext}
                  onChange={(e) => setAttachRecordContext(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 text-hospital-600"
                />
                携带病史/过敏史问诊
              </label>
              {onClearActivePatient && (
                <button
                  type="button"
                  onClick={onClearActivePatient}
                  aria-label="解除病历关联"
                  className="text-slate-400 hover:text-slate-700"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        <div className="mx-auto mb-2 flex max-w-3xl items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span>路由模式：</span>
            <select
              value={forceAgent}
              onChange={(e) => setForceAgent(e.target.value as "" | AgentType)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700 outline-none focus:border-hospital-300"
              disabled={loading}
            >
              {AGENT_OPTIONS.map((opt) => (
                <option key={opt.value || "auto"} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          <span className="text-[11px] text-slate-400">
            Enter 发送 · Shift+Enter 换行
          </span>
        </div>

        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(input);
              }
            }}
            placeholder="描述症状、问药品相互作用、查号源/医生排班或医保…"
            className="max-h-32 min-h-[44px] flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm outline-none focus:border-hospital-300 focus:bg-white focus:ring-2 focus:ring-hospital-100"
            disabled={loading}
          />
          <button
            type="submit"
            disabled={loading || !input.trim()}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-hospital-600 text-white hover:bg-hospital-700 disabled:opacity-50"
            aria-label="发送"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
          </button>
        </div>
        <p className="mx-auto mt-2 max-w-3xl text-[11px] text-slate-400">
          仅供参考，不构成诊疗建议。危急情况请立即就医或拨打急救电话。
        </p>
      </form>
    </div>
  );
}
