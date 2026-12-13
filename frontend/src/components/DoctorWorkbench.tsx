"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  ShieldX,
  Stethoscope,
  Wrench,
} from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import {
  getHitlHistory,
  getHitlPending,
  getHitlSessionEvidence,
  postHitl,
} from "@/lib/api";
import type { HITLQueueItem, TraceRecord } from "@/lib/types";
import { agentLabel, cn } from "@/lib/utils";
import { DoctorDutyBoard } from "./DoctorDutyBoard";
import { RiskBadge } from "./RiskBadge";

function formatSlaRemaining(seconds?: number | null, breached?: boolean) {
  if (seconds == null) return "SLA 15分钟";
  if (breached || seconds <= 0) {
    const overdueMin = Math.max(1, Math.ceil(Math.abs(seconds) / 60));
    return `已超时 ${overdueMin} 分钟`;
  }
  const min = Math.floor(seconds / 60);
  const sec = seconds % 60;
  return `剩余 ${min}:${String(sec).padStart(2, "0")}`;
}

export function DoctorWorkbench() {
  const {
    token,
    role,
    userId,
    authStatus,
    loadingStatus,
    claimDoctor,
    signInDoctor,
    signOut,
  } = useAuth();

  const [doctorIdInput, setDoctorIdInput] = useState("DR-001");
  const [passcodeInput, setPasscodeInput] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [workspaceView, setWorkspaceView] = useState<"hitl" | "schedule">("hitl");
  const [queueTab, setQueueTab] = useState<"pending" | "history">("pending");
  const [pendingItems, setPendingItems] = useState<HITLQueueItem[]>([]);
  const [historyItems, setHistoryItems] = useState<HITLQueueItem[]>([]);
  const [selectedToken, setSelectedToken] = useState<string | null>(null);
  const [loadingQueue, setLoadingQueue] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);

  const [evidenceMessages, setEvidenceMessages] = useState<
    Array<{ type?: string; content?: string }>
  >([]);
  const [evidenceTraces, setEvidenceTraces] = useState<TraceRecord[]>([]);
  const [loadingEvidence, setLoadingEvidence] = useState(false);

  const [note, setNote] = useState("");
  const [deciding, setDeciding] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const isDoctor = role === "doctor" && Boolean(token);

  const loadQueues = useCallback(async () => {
    if (!isDoctor || !token) return;
    setLoadingQueue(true);
    setQueueError(null);
    try {
      const [pRes, hRes] = await Promise.all([
        getHitlPending(token),
        getHitlHistory(token),
      ]);
      setPendingItems(pRes.items || []);
      setHistoryItems(hRes.items || []);
      setSelectedToken((prev) => {
        const activeList =
          queueTab === "pending" ? pRes.items || [] : hRes.items || [];
        if (prev && activeList.some((x) => x.token === prev)) return prev;
        return activeList[0]?.token || null;
      });
    } catch (e) {
      setQueueError(e instanceof Error ? e.message : "加载审方队列失败");
    } finally {
      setLoadingQueue(false);
    }
  }, [isDoctor, token, queueTab]);

  useEffect(() => {
    if (isDoctor) {
      void loadQueues();
    }
  }, [isDoctor, loadQueues]);

  const activeList = queueTab === "pending" ? pendingItems : historyItems;
  const selectedItem =
    activeList.find((item) => item.token === selectedToken) ||
    activeList[0] ||
    null;

  useEffect(() => {
    if (!isDoctor || !token || !selectedItem?.session_id) {
      setEvidenceMessages([]);
      setEvidenceTraces([]);
      return;
    }
    let cancelled = false;
    setLoadingEvidence(true);
    getHitlSessionEvidence(selectedItem.session_id, token)
      .then((res) => {
        if (cancelled) return;
        setEvidenceMessages(res.messages || []);
        setEvidenceTraces(res.traces || []);
      })
      .catch(() => {
        if (!cancelled) {
          setEvidenceMessages([]);
          setEvidenceTraces([]);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingEvidence(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isDoctor, token, selectedItem?.session_id, selectedItem?.token]);

  const handleAuthSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthLoading(true);
    try {
      if (authStatus?.requires_claim) {
        await claimDoctor(doctorIdInput.trim(), passcodeInput);
      } else {
        await signInDoctor(doctorIdInput.trim(), passcodeInput);
      }
      setPasscodeInput("");
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "认证失败");
    } finally {
      setAuthLoading(false);
    }
  };

  const handleDecision = async (action: "approve" | "modify" | "reject") => {
    if (!token || !selectedItem) return;
    setDeciding(true);
    setQueueError(null);
    setActionMsg(null);
    try {
      const res = await postHitl(
        {
          hitl_token: selectedItem.token,
          approved: action === "approve",
          action,
          doctor_id: userId || "DR-001",
          note: note.trim() || null,
        },
        token
      );
      setNote("");
      setActionMsg(
        `工单 ${selectedItem.token} 已完成处理（状态：${res.status}）`
      );
      await loadQueues();
    } catch (e) {
      setQueueError(e instanceof Error ? e.message : "提交审方决策失败");
    } finally {
      setDeciding(false);
    }
  };

  return (
    <div className="flex h-dvh flex-col bg-slate-50">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4">
        <div className="flex items-center gap-3">
          <Link
            href="/"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回患者端
          </Link>
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-orange-600 text-white">
              <Stethoscope className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-900">
                独立医生 HITL 审方工作台
              </div>
              <div className="text-[11px] text-slate-400">
                RBAC 鉴权隔离 · SLA 超时监控 · Thread 上下文与工具证据核查
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {isDoctor ? (
            <>
              <div
                role="tablist"
                aria-label="医生工作台视图切换"
                className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceView === "hitl"}
                  onClick={() => setWorkspaceView("hitl")}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium tabular-nums transition-colors",
                    workspaceView === "hitl"
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  )}
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-orange-600" />
                  HITL 审方队列 ({pendingItems.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceView === "schedule"}
                  onClick={() => setWorkspaceView("schedule")}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    workspaceView === "schedule"
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  )}
                >
                  <CalendarClock className="h-3.5 w-3.5 text-hospital-600" />
                  值班与会诊排班看板
                </button>
              </div>
              <span className="hidden rounded-lg bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 ring-1 ring-emerald-200 sm:inline-block">
                执业医师：{userId}
              </span>
              <button
                type="button"
                onClick={() => void loadQueues()}
                disabled={loadingQueue}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw
                  className={cn("h-3.5 w-3.5", loadingQueue && "animate-spin")}
                />
                刷新队列
              </button>
              <button
                type="button"
                onClick={() => void signOut()}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
              >
                <LogOut className="h-3.5 w-3.5" />
                退出医生登录
              </button>
            </>
          ) : (
            <span className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs text-slate-600">
              当前角色：{role === "patient" ? "患者（无审方权限 · HTTP 403）" : "未登录"}
            </span>
          )}
        </div>
      </header>

      {!isDoctor ? (
        <main className="flex flex-1 items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex items-center gap-2.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-orange-100 text-orange-700">
                <KeyRound className="h-5 w-5" />
              </div>
              <div>
                <h1 className="text-base font-semibold text-slate-900">
                  {authStatus?.requires_claim
                    ? "首次启用 · 设置医生审方口令"
                    : "执业医师身份认证"}
                </h1>
                <p className="text-xs text-slate-500">
                  {authStatus?.requires_claim
                    ? "当前未配置预设环境变量口令，请设置首个审方口令以启用医生权限。"
                    : "医生审方接口受 RBAC 鉴权保护，患者账号调用将被服务端拒绝（403）。"}
                </p>
              </div>
            </div>

            {loadingStatus ? (
              <div className="mt-6 flex items-center justify-center py-6 text-xs text-slate-500">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                正在检查认证配置…
              </div>
            ) : (
              <form onSubmit={handleAuthSubmit} className="mt-5 space-y-4">
                <label className="block text-xs font-medium text-slate-700">
                  医生工号
                  <input
                    required
                    value={doctorIdInput}
                    onChange={(e) => setDoctorIdInput(e.target.value)}
                    placeholder="例如：DR-001"
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-hospital-400 focus:bg-white"
                  />
                </label>

                <label className="block text-xs font-medium text-slate-700">
                  {authStatus?.requires_claim ? "设置审方口令（至少 6 位）" : "审方口令"}
                  <input
                    required
                    type="password"
                    minLength={authStatus?.requires_claim ? 6 : 1}
                    value={passcodeInput}
                    onChange={(e) => setPasscodeInput(e.target.value)}
                    placeholder={
                      authStatus?.requires_claim
                        ? "输入自定义口令（不少于 6 位）"
                        : "输入医生审方口令"
                    }
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-hospital-400 focus:bg-white"
                  />
                </label>

                {authError && (
                  <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                    {authError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={authLoading}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-orange-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-orange-700 disabled:opacity-60"
                >
                  {authLoading && <Loader2 className="h-4 w-4 animate-spin" />}
                  {authStatus?.requires_claim ? "认领口令并进入审方台" : "登录医生审方台"}
                </button>
              </form>
            )}
          </div>
        </main>
      ) : workspaceView === "schedule" ? (
        <main className="chat-scroll flex-1 overflow-y-auto p-5">
          <DoctorDutyBoard doctorToken={token} />
        </main>
      ) : (
        <main className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* Left Queue */}
          <aside className="flex w-full shrink-0 flex-col border-b border-slate-200 bg-white md:w-80 md:border-b-0 md:border-r">
            <div className="flex border-b border-slate-200 px-3 pt-2">
              <button
                type="button"
                onClick={() => setQueueTab("pending")}
                className={cn(
                  "flex-1 border-b-2 pb-2 text-xs font-medium",
                  queueTab === "pending"
                    ? "border-orange-600 text-orange-700"
                    : "border-transparent text-slate-500 hover:text-slate-800"
                )}
              >
                待审批队列 ({pendingItems.length})
              </button>
              <button
                type="button"
                onClick={() => setQueueTab("history")}
                className={cn(
                  "flex-1 border-b-2 pb-2 text-xs font-medium",
                  queueTab === "history"
                    ? "border-hospital-600 text-hospital-700"
                    : "border-transparent text-slate-500 hover:text-slate-800"
                )}
              >
                已审结记录 ({historyItems.length})
              </button>
            </div>

            <div className="chat-scroll flex-1 space-y-2 overflow-y-auto p-3">
              {activeList.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-200 py-10 text-center text-xs text-slate-400">
                  {queueTab === "pending"
                    ? "当前暂无待审批的高风险工单"
                    : "暂无历史审结记录"}
                </div>
              ) : (
                activeList.map((item) => {
                  const active = selectedItem?.token === item.token;
                  const urgent =
                    item.status === "pending" &&
                    (item.sla_breached || (item.sla_remaining_seconds ?? 999) < 300);
                  return (
                    <button
                      key={item.token}
                      type="button"
                      onClick={() => setSelectedToken(item.token)}
                      className={cn(
                        "w-full rounded-xl border p-3 text-left transition",
                        active
                          ? "border-orange-300 bg-orange-50/70"
                          : "border-slate-200 bg-white hover:bg-slate-50"
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <RiskBadge level={item.risk_level} />
                        {item.status === "pending" ? (
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 text-[11px] font-medium",
                              item.sla_breached
                                ? "text-rose-600"
                                : urgent
                                ? "text-amber-700"
                                : "text-slate-500"
                            )}
                          >
                            {item.sla_breached ? (
                              <AlertTriangle className="h-3 w-3" />
                            ) : (
                              <Clock className="h-3 w-3" />
                            )}
                            {formatSlaRemaining(
                              item.sla_remaining_seconds,
                              item.sla_breached
                            )}
                          </span>
                        ) : (
                          <span className="text-[11px] font-medium text-emerald-700">
                            {item.status}
                          </span>
                        )}
                      </div>
                      <div className="mt-2 line-clamp-2 text-xs font-medium text-slate-800">
                        {item.message}
                      </div>
                      <div className="mt-1.5 font-mono text-[10px] text-slate-400">
                        {item.token}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right Detail & Decision */}
          <section className="chat-scroll flex-1 overflow-y-auto p-5">
            {queueError && (
              <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {queueError}
              </div>
            )}
            {actionMsg && (
              <div className="mb-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                {actionMsg}
              </div>
            )}

            {!selectedItem ? (
              <div className="flex h-full items-center justify-center text-sm text-slate-400">
                请从左侧选择一条 HITL 工单进行核查与审批
              </div>
            ) : (
              <div className="mx-auto max-w-3xl space-y-4">
                <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                    <div className="flex items-center gap-2">
                      <RiskBadge level={selectedItem.risk_level} />
                      <span className="font-mono text-xs text-slate-500">
                        {selectedItem.token}
                      </span>
                      <span className="text-xs text-slate-400">·</span>
                      <span className="font-mono text-xs text-slate-500">
                        thread: {selectedItem.session_id}
                      </span>
                    </div>
                    {selectedItem.status === "pending" ? (
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium",
                          selectedItem.sla_breached
                            ? "bg-rose-50 text-rose-700 ring-1 ring-rose-200"
                            : "bg-amber-50 text-amber-800 ring-1 ring-amber-200"
                        )}
                      >
                        <Clock className="h-3.5 w-3.5" />
                        {formatSlaRemaining(
                          selectedItem.sla_remaining_seconds,
                          selectedItem.sla_breached
                        )}
                      </span>
                    ) : (
                      <span className="rounded-lg bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700">
                        已审结：{selectedItem.status}（{selectedItem.doctor_id}）
                      </span>
                    )}
                  </div>

                  <div className="mt-3 space-y-3">
                    <div>
                      <div className="text-[11px] font-medium text-slate-500">
                        患者原始诉求
                      </div>
                      <div className="mt-1 rounded-xl bg-slate-50 p-3 text-sm text-slate-800">
                        {selectedItem.message}
                      </div>
                    </div>

                    <div>
                      <div className="text-[11px] font-medium text-slate-500">
                        AI 草稿回复（待医生确认）
                      </div>
                      <div className="mt-1 whitespace-pre-wrap rounded-xl border border-orange-100 bg-orange-50/40 p-3 text-sm leading-relaxed text-slate-800">
                        {selectedItem.draft_reply}
                      </div>
                    </div>

                    {selectedItem.agent_path.length > 0 && (
                      <div className="text-xs text-slate-500">
                        执行链路：
                        <span className="font-medium text-hospital-700">
                          {selectedItem.agent_path.map(agentLabel).join(" → ")}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Tool Evidence & Thread History */}
                <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                  <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-slate-800">
                    <Wrench className="h-4 w-4 text-hospital-600" />
                    工具调用证据 &amp; Thread 完整上下文
                  </div>

                  {selectedItem.tool_calls.length > 0 ? (
                    <div className="mb-3 space-y-2">
                      {selectedItem.tool_calls.map((tc, idx) => (
                        <div
                          key={idx}
                          className="rounded-xl border border-slate-200 bg-slate-50 p-2.5 text-xs"
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-mono font-medium text-hospital-700">
                              {tc.name}
                            </span>
                            <span className="text-[11px] text-slate-500">
                              状态：{tc.status || "ok"}
                              {tc.duration_ms != null ? ` · ${tc.duration_ms}ms` : ""}
                            </span>
                          </div>
                          {tc.result && (
                            <div className="mt-1.5 whitespace-pre-wrap text-[11px] text-slate-600">
                              {tc.result}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="mb-3 text-xs text-slate-400">
                      本轮未产生工具写入调用。
                    </div>
                  )}

                  {loadingEvidence ? (
                    <div className="flex items-center gap-2 text-xs text-slate-400">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      正在加载会话上下文…
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-medium text-slate-500">
                        会话历史记录 ({evidenceMessages.length} 条消息 · {evidenceTraces.length} 条链路)
                      </div>
                      <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-xl bg-slate-50 p-2.5 text-xs">
                        {evidenceMessages.length === 0 ? (
                          <div className="text-slate-400">
                            Checkpointer 暂无额外历史消息。
                          </div>
                        ) : (
                          evidenceMessages.map((m, i) => (
                            <div key={i} className="text-slate-700">
                              <span className="font-semibold">
                                [{m.type === "human" ? "患者" : "助手"}]
                              </span>{" "}
                              {m.content}
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Doctor Signature Actions */}
                {selectedItem.status === "pending" && (
                  <div className="rounded-2xl border border-orange-200 bg-white p-4 shadow-sm">
                    <label className="block text-xs font-medium text-slate-700">
                      医生签字备注 / 修订指导（签字工号：{userId}）
                      <textarea
                        rows={2}
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        disabled={deciding}
                        placeholder="若选择「修改重生成」，请填写具体医学指导意见（如：补充肝肾功能复查提示）"
                        className="mt-1.5 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-orange-300 focus:bg-white"
                      />
                    </label>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={deciding}
                        onClick={() => void handleDecision("approve")}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
                      >
                        {deciding ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <ShieldCheck className="h-4 w-4" />
                        )}
                        签字批准
                      </button>
                      <button
                        type="button"
                        disabled={deciding}
                        onClick={() => void handleDecision("modify")}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-60"
                      >
                        {deciding ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <RefreshCw className="h-4 w-4" />
                        )}
                        修改并重生成
                      </button>
                      <button
                        type="button"
                        disabled={deciding}
                        onClick={() => void handleDecision("reject")}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-white px-4 py-2.5 text-xs font-medium text-rose-700 ring-1 ring-rose-200 hover:bg-rose-50 disabled:opacity-60"
                      >
                        {deciding ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <ShieldX className="h-4 w-4" />
                        )}
                        驳回请求
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        </main>
      )}
    </div>
  );
}
