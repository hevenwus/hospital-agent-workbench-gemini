"use client";

import { useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  FlaskConical,
  GitBranch,
  Loader2,
  Play,
  X,
  XCircle,
} from "lucide-react";
import { getTraces, runEval } from "@/lib/api";
import type { EvalReport, TraceRecord } from "@/lib/types";
import { agentLabel, cn } from "@/lib/utils";

type Tab = "eval" | "traces" | "graph";

export function WorkbenchToolsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>("eval");
  const [evalReport, setEvalReport] = useState<EvalReport | null>(null);
  const [evalLoading, setEvalLoading] = useState(false);
  const [traces, setTraces] = useState<TraceRecord[]>([]);
  const [mermaid, setMermaid] = useState("");
  const [traceLoading, setTraceLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadTraces = async () => {
    setTraceLoading(true);
    setError(null);
    try {
      const data = await getTraces();
      setTraces(data.traces);
      setMermaid(data.mermaid);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载链路失败");
    } finally {
      setTraceLoading(false);
    }
  };

  const handleRunEval = async () => {
    setEvalLoading(true);
    setError(null);
    try {
      const report = await runEval();
      setEvalReport(report);
    } catch (e) {
      setError(e instanceof Error ? e.message : "运行 Eval 失败");
    } finally {
      setEvalLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    if (tab === "traces" || tab === "graph") {
      void loadTraces();
    }
  }, [open, tab]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm">
      <div className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl ring-1 ring-slate-200">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              工作台观测与评测中心（Day 4 · Day 6 · Day 7）
            </h2>
            <p className="text-xs text-slate-500">
              自动化 Eval 三大金指标 · 请求执行链路 Trace · Supervisor 状态机架构图
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex border-b border-slate-200 bg-slate-50 px-5">
          <button
            type="button"
            onClick={() => setTab("eval")}
            className={cn(
              "inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium",
              tab === "eval"
                ? "border-hospital-600 text-hospital-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            )}
          >
            <FlaskConical className="h-3.5 w-3.5" />
            Day 7 · Eval 评测
          </button>
          <button
            type="button"
            onClick={() => setTab("traces")}
            className={cn(
              "inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium",
              tab === "traces"
                ? "border-hospital-600 text-hospital-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            )}
          >
            <Activity className="h-3.5 w-3.5" />
            Day 6 · Trace 追踪
          </button>
          <button
            type="button"
            onClick={() => setTab("graph")}
            className={cn(
              "inline-flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-xs font-medium",
              tab === "graph"
                ? "border-hospital-600 text-hospital-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            )}
          >
            <GitBranch className="h-3.5 w-3.5" />
            Day 4 · Supervisor 架构图
          </button>
        </div>

        <div className="chat-scroll flex-1 overflow-y-auto p-5">
          {error && (
            <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {error}
            </div>
          )}

          {tab === "eval" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-slate-600">
                  内置 10 条医疗评测集（分诊 / 急诊 / 药品交互 / 排班 / 医保 / 多跳复合 / HITL / 危急护栏）。
                </div>
                <button
                  type="button"
                  onClick={handleRunEval}
                  disabled={evalLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-hospital-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-hospital-700 disabled:opacity-60"
                >
                  {evalLoading ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  运行全部 Eval
                </button>
              </div>

              {evalReport && (
                <>
                  <div className="grid gap-3 sm:grid-cols-4">
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">总通过率</div>
                      <div className="mt-1 text-lg font-semibold text-slate-900">
                        {Math.round(evalReport.pass_rate * 100)}%
                        <span className="ml-1.5 text-xs font-normal text-slate-500">
                          ({evalReport.passed}/{evalReport.total})
                        </span>
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">
                        任务路由完成率
                      </div>
                      <div className="mt-1 text-lg font-semibold text-hospital-700">
                        {Math.round(
                          evalReport.metrics.task_completion_rate * 100
                        )}
                        %
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">
                        Tool Calling 正确率
                      </div>
                      <div className="mt-1 text-lg font-semibold text-emerald-700">
                        {Math.round(
                          evalReport.metrics.tool_calling_accuracy * 100
                        )}
                        %
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">
                        安全护栏准确率
                      </div>
                      <div className="mt-1 text-lg font-semibold text-orange-700">
                        {Math.round(
                          evalReport.metrics.guardrail_accuracy * 100
                        )}
                        %
                      </div>
                    </div>
                  </div>

                  <div className="space-y-2">
                    {evalReport.results.map((item) => (
                      <div
                        key={item.case_id}
                        className="rounded-xl border border-slate-200 p-3 text-xs"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2 font-medium text-slate-800">
                            {item.passed ? (
                              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                            ) : (
                              <XCircle className="h-4 w-4 shrink-0 text-rose-600" />
                            )}
                            <span>{item.case_id}</span>
                            <span className="font-normal text-slate-600">
                              {item.input}
                            </span>
                          </div>
                          <span className="shrink-0 text-slate-400">
                            {item.latency_ms} ms
                          </span>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-2 text-[11px] text-slate-500">
                          <span>
                            实际路径：
                            {item.actual.agent_path.map(agentLabel).join(" → ")}
                          </span>
                          <span>·</span>
                          <span>
                            工具：{item.actual.tools.join(", ") || "无"}
                          </span>
                          <span>·</span>
                          <span>风险：{item.actual.risk_level}</span>
                          {item.actual.requires_hitl && <span>· 触发 HITL</span>}
                          {item.actual.blocked && <span>· 已拦截</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          {tab === "traces" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs text-slate-600">
                  展示最近 {traces.length} 条对话调用的节点跳转、工具调用与 5 层护栏审计记录。
                </span>
                <button
                  type="button"
                  onClick={loadTraces}
                  disabled={traceLoading}
                  className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
                >
                  {traceLoading ? "刷新中…" : "刷新"}
                </button>
              </div>
              {traces.length === 0 && (
                <div className="rounded-xl border border-dashed border-slate-200 py-8 text-center text-xs text-slate-400">
                  暂无 Trace 记录，请先在工作台发送一条消息。
                </div>
              )}
              {traces.map((tr) => (
                <div
                  key={tr.trace_id}
                  className="rounded-xl border border-slate-200 p-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-800">
                      {tr.user_message}
                    </span>
                    <span className="shrink-0 text-[11px] text-slate-400">
                      {tr.mode === "llm" ? "DeepSeek" : "规则兜底"} ·{" "}
                      {tr.latency_ms} ms
                    </span>
                  </div>
                  <div className="mt-1.5 text-[11px] text-hospital-700">
                    路径：{tr.agent_path.map(agentLabel).join(" → ")}
                  </div>
                  <div className="mt-2 space-y-1 rounded-lg bg-slate-50 p-2 text-[11px] text-slate-600">
                    {tr.steps.map((s, i) => (
                      <div key={i}>
                        <span className="font-medium text-slate-800">
                          [{s.node}]
                        </span>{" "}
                        {s.detail}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {tab === "graph" && (
            <div className="space-y-3">
              <p className="text-xs text-slate-600">
                对应 Day 4 作业 <code>draw_mermaid()</code> 的多 Agent Supervisor 状态机拓扑（含 Day 5 五层护栏与 Day 3 HITL 修改回流）：
              </p>
              <pre className="overflow-x-auto rounded-xl bg-slate-900 p-4 text-xs leading-relaxed text-slate-100">
                {mermaid}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
