"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowRight,
  BarChart3,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Filter,
  FlaskConical,
  GitBranch,
  Loader2,
  Play,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  LabelList,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { exportTracesReport, getMetrics, getTraces, runEval } from "@/lib/api";
import type {
  AgentPerformanceStat,
  EvalReport,
  MetricsResponse,
  TraceRecord,
  TraceStep,
} from "@/lib/types";
import { agentLabel, cn } from "@/lib/utils";

type Tab = "eval" | "traces" | "metrics" | "graph";
type AgentFilter = "all" | "triage" | "appointment" | "insurance" | "drug";

const AGENT_FILTER_OPTIONS: Array<{ value: AgentFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "triage", label: "分诊" },
  { value: "appointment", label: "预约" },
  { value: "insurance", label: "保险" },
  { value: "drug", label: "药品安全" },
];

const NODE_DISPLAY: Record<string, string> = {
  input_guardrail: "Layer 1 输入护栏",
  supervisor: "Supervisor 调度",
  triage: "分诊专家",
  appointment: "预约专家",
  drug: "药品安全专家",
  insurance: "保险专家",
  output_audit: "Layer 3/4 输出审计",
  final: "最终汇总 / HITL",
  hitl_modify: "医生修订重生成",
};

function stepNodeLabel(node: string) {
  return NODE_DISPLAY[node] || agentLabel(node);
}

function statusMeta(status?: TraceStep["status"]) {
  switch (status) {
    case "blocked":
      return {
        label: "已拦截",
        border: "border-rose-200 bg-rose-50/50",
        dot: "bg-rose-600",
        textTone: "text-rose-700",
      };
    case "error":
      return {
        label: "降级/异常",
        border: "border-amber-200 bg-amber-50/50",
        dot: "bg-amber-600",
        textTone: "text-amber-700",
      };
    case "hitl":
      return {
        label: "待医生审批",
        border: "border-orange-200 bg-orange-50/50",
        dot: "bg-orange-500",
        textTone: "text-orange-700",
      };
    default:
      return {
        label: "完成",
        border: "border-slate-200 bg-white",
        dot: "bg-emerald-600",
        textTone: "text-emerald-700",
      };
  }
}

function traceHasAgent(tr: TraceRecord, agent: AgentFilter): boolean {
  if (agent === "all") return true;
  if (tr.agent_path.includes(agent)) return true;
  return tr.steps.some((s) => s.node === agent);
}

function stepMatchesSearch(
  step: TraceStep,
  trace: TraceRecord,
  queryLower: string
): boolean {
  if (!queryLower) return true;
  const stepToolNames = Array.isArray(step.state_diff?.tools)
    ? (step.state_diff?.tools as string[])
    : [];
  const relatedTools = (trace.tool_calls || []).filter((tc) =>
    stepToolNames.includes(tc.name)
  );
  const haystack = [
    step.node,
    stepNodeLabel(step.node),
    step.detail,
    step.input_summary || "",
    step.output_summary || "",
    step.state_diff ? JSON.stringify(step.state_diff) : "",
    ...relatedTools.map(
      (tc) => `${tc.name} ${JSON.stringify(tc.args)} ${tc.result || ""}`
    ),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(queryLower);
}

function traceMatchesSearch(tr: TraceRecord, queryLower: string): boolean {
  if (!queryLower) return true;
  const baseHaystack = [
    tr.trace_id,
    tr.session_id,
    tr.user_message,
    tr.routing_reason || "",
    tr.risk_level,
    tr.mode,
    tr.handoff_summary ? JSON.stringify(tr.handoff_summary) : "",
    tr.agent_path.map(agentLabel).join(" "),
    ...tr.tool_calls.map(
      (tc) => `${tc.name} ${JSON.stringify(tc.args)} ${tc.result || ""}`
    ),
  ]
    .join(" ")
    .toLowerCase();
  if (baseHaystack.includes(queryLower)) return true;
  return tr.steps.some((s) => stepMatchesSearch(s, tr, queryLower));
}

const CHART_AGENTS_ORDER = ["triage", "appointment", "insurance", "drug"] as const;

const AGENT_BAR_COLORS: Record<string, string> = {
  triage: "#0284c7",
  appointment: "#6366f1",
  insurance: "#10b981",
  drug: "#f59e0b",
};

function computeClientAgentStats(records: TraceRecord[]): AgentPerformanceStat[] {
  const perCalls: Record<string, number> = { triage: 0, appointment: 0, insurance: 0, drug: 0 };
  const perSucc: Record<string, number> = { triage: 0, appointment: 0, insurance: 0, drug: 0 };
  const perErr: Record<string, number> = { triage: 0, appointment: 0, insurance: 0, drug: 0 };
  const perDurs: Record<string, number[]> = { triage: [], appointment: [], insurance: [], drug: [] };

  for (const tr of records) {
    const traceHasErr = (tr.tool_calls || []).some((t) => t.status === "error" || t.status === "denied");
    const seen = new Set<string>();
    for (const s of tr.steps || []) {
      if ((CHART_AGENTS_ORDER as readonly string[]).includes(s.node)) {
        seen.add(s.node);
        perCalls[s.node] += 1;
        if (s.status === "error" || s.status === "blocked") perErr[s.node] += 1;
        else perSucc[s.node] += 1;
        if (typeof s.duration_ms === "number") perDurs[s.node].push(Math.max(0, s.duration_ms));
      }
    }
    const workers = Array.from(new Set(tr.agent_path || [])).filter((n) =>
      (CHART_AGENTS_ORDER as readonly string[]).includes(n)
    );
    for (const w of workers) {
      if (!seen.has(w)) {
        perCalls[w] += 1;
        if (traceHasErr) perErr[w] += 1;
        else perSucc[w] += 1;
        perDurs[w].push(Math.max(0, Math.round((tr.latency_ms || 0) / Math.max(1, workers.length))));
      }
    }
  }

  return CHART_AGENTS_ORDER.map((ag) => {
    const calls = perCalls[ag];
    const succ = perSucc[ag];
    const err = perErr[ag];
    const durs = perDurs[ag].slice().sort((a, b) => a - b);
    const total = durs.reduce((acc, v) => acc + v, 0);
    const p95 = durs.length
      ? durs[Math.min(durs.length - 1, Math.round((durs.length - 1) * 0.95))]
      : 0;
    return {
      agent: ag,
      label: agentLabel(ag),
      calls,
      success_count: succ,
      error_count: err,
      success_rate: calls ? Number((succ / calls).toFixed(4)) : 0,
      avg_duration_ms: durs.length ? Number((total / durs.length).toFixed(1)) : 0,
      p95_duration_ms: p95,
      total_duration_ms: total,
    };
  });
}

interface TooltipPayloadItem {
  name?: string;
  value?: number | string;
  color?: string;
  unit?: string;
  payload?: Record<string, unknown>;
}

function ChartTooltipBox({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: TooltipPayloadItem[];
  label?: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const extra = payload[0]?.payload;
  const queryPreview =
    extra && typeof extra.queryPreview === "string" ? extra.queryPreview : null;
  const pathPreview =
    extra && typeof extra.pathPreview === "string" ? extra.pathPreview : null;

  return (
    <div className="rounded-lg border border-slate-200 bg-white/95 px-3 py-2 text-[11px] shadow-lg backdrop-blur-sm">
      {label && <div className="mb-1 font-semibold text-slate-900">{label}</div>}
      {queryPreview && (
        <div className="mb-1 max-w-[220px] truncate text-slate-500">
          {queryPreview}
        </div>
      )}
      {pathPreview && (
        <div className="mb-1.5 text-[10px] text-hospital-700">{pathPreview}</div>
      )}
      <div className="space-y-0.5 tabular-nums">
        {payload.map((entry, idx) => (
          <div key={`${entry.name || idx}`} className="flex items-center justify-between gap-4">
            <span className="inline-flex items-center gap-1.5 text-slate-600">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: entry.color || "#0284c7" }}
              />
              {entry.name}
            </span>
            <span className="font-semibold text-slate-900">
              {entry.value}
              {entry.unit || ""}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function AgentPerformanceChartsGrid({
  stats,
  tracesForTrend,
  compact = false,
}: {
  stats: AgentPerformanceStat[];
  tracesForTrend?: TraceRecord[];
  compact?: boolean;
}) {
  const statsMap = new Map(stats.map((s) => [s.agent, s]));
  const orderedStats = CHART_AGENTS_ORDER.map(
    (ag) =>
      statsMap.get(ag) || {
        agent: ag,
        label: agentLabel(ag),
        calls: 0,
        success_count: 0,
        error_count: 0,
        success_rate: 0,
        avg_duration_ms: 0,
        p95_duration_ms: 0,
        total_duration_ms: 0,
      }
  );
  const hasCalls = orderedStats.some((s) => s.calls > 0);
  const chartData = orderedStats.map((s) => ({
    agent: s.agent,
    name: s.label.replace("专家", ""),
    fullName: s.label,
    color: AGENT_BAR_COLORS[s.agent] || "#0284c7",
    success_count: s.success_count,
    error_count: s.error_count,
    success_rate_pct: Number((s.success_rate * 100).toFixed(1)),
    avg_duration_ms: s.avg_duration_ms,
    p95_duration_ms: s.p95_duration_ms,
    calls: s.calls,
  }));

  const calledAgents = chartData.filter((d) => d.calls > 0);
  const slowestAgent = calledAgents.reduce<(typeof chartData)[number] | null>(
    (acc, cur) => (!acc || cur.avg_duration_ms > acc.avg_duration_ms ? cur : acc),
    null
  );

  const trendData = (tracesForTrend || [])
    .slice(0, 20)
    .reverse()
    .map((tr, idx) => ({
      seq: `#${idx + 1}`,
      latency_ms: tr.latency_ms,
      steps_count: tr.steps.length,
      queryPreview: tr.user_message,
      pathPreview: tr.agent_path
        .filter((a) => a !== "supervisor")
        .map(agentLabel)
        .join(" → "),
    }));

  if (!hasCalls) {
    return (
      <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 py-8 text-center text-xs text-slate-500">
        暂无多 Agent 执行统计数据，在工作台发送请求后将自动生成成功率与平均耗时对比柱状图。
      </div>
    );
  }

  const heightCls = compact ? "h-48 w-full min-w-0" : "h-56 w-full min-w-0";

  return (
    <div className="space-y-4">
      {/* Dedicated Average Latency Comparison BarChart across 4 Specialist Agents */}
      <div className="rounded-xl border border-slate-200 bg-white p-3.5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold text-slate-900">
              各 Agent 平均耗时对比柱状图（分诊 · 预约 · 保险 · 药品安全）
            </h4>
            <p className="text-[11px] text-slate-500">
              基于 Recharts 实时对比四大专家节点的单次平均执行耗时（单位：ms）
              {slowestAgent &&
                ` · 当前峰值节点：${slowestAgent.name} (${slowestAgent.avg_duration_ms} ms)`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
            {chartData.map((d) => (
              <span key={d.agent} className="inline-flex items-center gap-1 tabular-nums">
                <span
                  className="h-2.5 w-2.5 rounded-xs"
                  style={{ backgroundColor: d.color }}
                />
                {d.name}
              </span>
            ))}
          </div>
        </div>
        <div className={heightCls}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              data={chartData}
              margin={{ top: 18, right: 16, left: -4, bottom: 0 }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
              <XAxis
                dataKey="name"
                tick={{ fontSize: 11, fill: "#334155", fontWeight: 500 }}
                axisLine={{ stroke: "#cbd5e1" }}
                tickLine={false}
              />
              <YAxis
                tickFormatter={(v) => `${v}ms`}
                tick={{ fontSize: 11, fill: "#64748b" }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip content={<ChartTooltipBox />} />
              <Bar
                dataKey="avg_duration_ms"
                name="平均耗时"
                unit=" ms"
                radius={[6, 6, 0, 0]}
                maxBarSize={48}
              >
                {chartData.map((entry) => (
                  <Cell key={entry.agent} fill={entry.color} />
                ))}
                <LabelList
                  dataKey="avg_duration_ms"
                  position="top"
                  formatter={(v: unknown) => `${v ?? 0} ms`}
                  style={{ fontSize: "11px", fill: "#334155", fontWeight: 600 }}
                />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <h4 className="text-xs font-semibold text-slate-900">
                各 Agent 执行成功率与调用分布
              </h4>
              <p className="text-[11px] text-slate-500">
                堆叠柱状：成功/异常次数（左轴）· 折线：成功率 %（右轴）
              </p>
            </div>
          </div>
          <div className={heightCls}>
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                data={chartData}
                margin={{ top: 8, right: 8, left: -16, bottom: 0 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis
                  dataKey="name"
                  tick={{ fontSize: 11, fill: "#475569" }}
                  axisLine={{ stroke: "#cbd5e1" }}
                  tickLine={false}
                />
                <YAxis
                  yAxisId="left"
                  allowDecimals={false}
                  tick={{ fontSize: 11, fill: "#64748b" }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  yAxisId="right"
                  orientation="right"
                  domain={[0, 100]}
                  tickFormatter={(v) => `${v}%`}
                  tick={{ fontSize: 11, fill: "#0284c7" }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip content={<ChartTooltipBox />} />
                <Legend wrapperStyle={{ fontSize: "11px" }} />
                <Bar
                  yAxisId="left"
                  dataKey="success_count"
                  name="成功次数"
                  stackId="calls"
                  fill="#10b981"
                  radius={[0, 0, 0, 0]}
                  maxBarSize={36}
                />
                <Bar
                  yAxisId="left"
                  dataKey="error_count"
                  name="异常/降级"
                  stackId="calls"
                  fill="#f43f5e"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={36}
                />
                <Line
                  yAxisId="right"
                  type="monotone"
                  dataKey="success_rate_pct"
                  name="成功率"
                  unit="%"
                  stroke="#0284c7"
                  strokeWidth={2.5}
                  dot={{ r: 4, fill: "#0284c7", strokeWidth: 2, stroke: "#fff" }}
                  activeDot={{ r: 5 }}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <h4 className="text-xs font-semibold text-slate-900">
                各 Agent 平均耗时与 P95 耗时分布
              </h4>
              <p className="text-[11px] text-slate-500">
                均值 vs 长尾延迟对比（单位：ms）
              </p>
            </div>
          </div>
          <div className={heightCls}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={chartData}
                margin={{ top: 8, right: 8, left: -12, bottom: 0 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis
                  dataKey="name"
                  tick={{ fontSize: 11, fill: "#475569" }}
                  axisLine={{ stroke: "#cbd5e1" }}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fontSize: 11, fill: "#64748b" }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip content={<ChartTooltipBox />} />
                <Legend wrapperStyle={{ fontSize: "11px" }} />
                <Bar
                  dataKey="avg_duration_ms"
                  name="平均耗时"
                  unit=" ms"
                  fill="#0ea5e9"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={28}
                />
                <Bar
                  dataKey="p95_duration_ms"
                  name="P95 耗时"
                  unit=" ms"
                  fill="#6366f1"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={28}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {!compact && trendData.length > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white p-3.5">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <h4 className="text-xs font-semibold text-slate-900">
                最近多 Agent 协同链路端到端耗时趋势
              </h4>
              <p className="text-[11px] text-slate-500">
                展示最近 {trendData.length} 次会话链路从输入护栏到输出审计的总耗时变化
              </p>
            </div>
          </div>
          <div className="h-48 w-full min-w-0">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={trendData}
                margin={{ top: 8, right: 12, left: -12, bottom: 0 }}
              >
                <defs>
                  <linearGradient id="traceLatencyFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#0284c7" stopOpacity={0.25} />
                    <stop offset="95%" stopColor="#0284c7" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis
                  dataKey="seq"
                  tick={{ fontSize: 11, fill: "#64748b" }}
                  axisLine={{ stroke: "#cbd5e1" }}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fontSize: 11, fill: "#64748b" }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip content={<ChartTooltipBox />} />
                <Area
                  type="monotone"
                  dataKey="latency_ms"
                  name="端到端耗时"
                  unit=" ms"
                  stroke="#0284c7"
                  strokeWidth={2}
                  fill="url(#traceLatencyFill)"
                  dot={{ r: 3, fill: "#0284c7" }}
                  activeDot={{ r: 5 }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
    </div>
  );
}

export function WorkbenchToolsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>("traces");
  const [evalReport, setEvalReport] = useState<EvalReport | null>(null);
  const [evalLoading, setEvalLoading] = useState(false);
  const [traces, setTraces] = useState<TraceRecord[]>([]);
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [expandedSteps, setExpandedSteps] = useState<Record<number, boolean>>(
    {}
  );
  const [highlightedStepIdx, setHighlightedStepIdx] = useState<number | null>(
    null
  );
  const [agentFilter, setAgentFilter] = useState<AgentFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyMatchingSteps, setOnlyMatchingSteps] = useState(false);
  const [liveTracePolling, setLiveTracePolling] = useState(true);
  const [showTraceCharts, setShowTraceCharts] = useState(false);
  const [mermaid, setMermaid] = useState("");
  const [traceLoading, setTraceLoading] = useState(false);
  const [metrics, setMetrics] = useState<MetricsResponse | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [lastExportJson, setLastExportJson] = useState<string | null>(null);
  const [showExportPreview, setShowExportPreview] = useState(false);
  const [copiedExport, setCopiedExport] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stepRefs = useRef<Record<number, HTMLDivElement | null>>({});

  const loadTraces = useCallback(async (silent = false) => {
    if (!silent) {
      setTraceLoading(true);
      setError(null);
    }
    try {
      const data = await getTraces(200);
      setTraces(data.traces);
      setMermaid(data.mermaid);
      setSelectedTraceId((prev) => {
        if (prev && data.traces.some((t) => t.trace_id === prev)) return prev;
        return data.traces[0]?.trace_id || null;
      });
    } catch (e) {
      if (!silent) {
        setError(e instanceof Error ? e.message : "加载链路失败");
      }
    } finally {
      if (!silent) {
        setTraceLoading(false);
      }
    }
  }, []);

  const loadMetrics = useCallback(async () => {
    setMetricsLoading(true);
    setError(null);
    try {
      const [metricsData, tracesData] = await Promise.all([
        getMetrics(),
        getTraces(50).catch(() => null),
      ]);
      setMetrics(metricsData);
      if (tracesData) {
        setTraces(tracesData.traces);
        setMermaid(tracesData.mermaid);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载监控指标失败");
    } finally {
      setMetricsLoading(false);
    }
  }, []);

  const handleExportJson = async (scope: "all" | "filtered") => {
    setExporting(true);
    setError(null);
    setExportNotice(null);
    setCopiedExport(false);
    try {
      const report = await exportTracesReport(
        scope === "filtered"
          ? {
              limit: 2000,
              agent: agentFilter,
              q: searchQuery,
            }
          : { limit: 2000 }
      );
      const stamp = report.exported_at
        .replace(/[-:]/g, "")
        .slice(0, 15)
        .replace("T", "-");
      const filename =
        scope === "filtered"
          ? `hospital-agent-traces-filtered-${stamp}.json`
          : `hospital-agent-traces-${stamp}.json`;
      const formattedJson = JSON.stringify(report, null, 2);
      setLastExportJson(formattedJson);
      setShowExportPreview(false);

      const blob = new Blob([formattedJson], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);

      const totalSteps = report.traces.reduce(
        (acc, t) => acc + (t.steps?.length || 0),
        0
      );
      const ratePct = Math.round((report.metrics?.overall_success_rate ?? 1) * 100);
      setExportNotice(
        `已导出 ${filename}（${report.total_traces} 条脱敏链路 · ${totalSteps} 步轨迹 · 整体成功率 ${ratePct}%）`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "导出 JSON 报告失败");
    } finally {
      setExporting(false);
    }
  };

  const handleCopyExportedJson = async () => {
    if (!lastExportJson) return;
    try {
      await navigator.clipboard.writeText(lastExportJson);
      setCopiedExport(true);
      window.setTimeout(() => setCopiedExport(false), 2000);
    } catch {
      setError("复制 JSON 失败，请检查浏览器剪贴板权限");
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
      void loadTraces(false);
    } else if (tab === "metrics") {
      void loadMetrics();
    }
  }, [open, tab, loadTraces, loadMetrics]);

  useEffect(() => {
    if (!open || tab !== "traces" || !liveTracePolling) return;
    const timer = window.setInterval(() => {
      void loadTraces(true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [open, tab, liveTracePolling, loadTraces]);

  useEffect(() => {
    if (highlightedStepIdx === null) return;
    const timer = window.setTimeout(() => setHighlightedStepIdx(null), 1400);
    return () => window.clearTimeout(timer);
  }, [highlightedStepIdx]);

  useEffect(() => {
    if (!exportNotice || showExportPreview) return;
    const timer = window.setTimeout(() => setExportNotice(null), 7000);
    return () => window.clearTimeout(timer);
  }, [exportNotice, showExportPreview]);

  const queryLower = searchQuery.trim().toLowerCase();

  const agentCounts = useMemo(() => {
    const counts: Record<AgentFilter, number> = {
      all: traces.length,
      triage: 0,
      appointment: 0,
      insurance: 0,
      drug: 0,
    };
    for (const tr of traces) {
      if (traceHasAgent(tr, "triage")) counts.triage += 1;
      if (traceHasAgent(tr, "appointment")) counts.appointment += 1;
      if (traceHasAgent(tr, "insurance")) counts.insurance += 1;
      if (traceHasAgent(tr, "drug")) counts.drug += 1;
    }
    return counts;
  }, [traces]);

  const filteredTraces = useMemo(() => {
    return traces.filter(
      (tr) =>
        traceHasAgent(tr, agentFilter) && traceMatchesSearch(tr, queryLower)
    );
  }, [traces, agentFilter, queryLower]);

  const liveChartStats = useMemo(
    () => computeClientAgentStats(filteredTraces),
    [filteredTraces]
  );

  if (!open) return null;

  const activeTrace =
    filteredTraces.find((t) => t.trace_id === selectedTraceId) ||
    filteredTraces[0] ||
    null;

  const hasActiveFilter = agentFilter !== "all" || queryLower.length > 0;

  const stepMatchesFilters = (step: TraceStep, trace: TraceRecord) => {
    const agentOk =
      agentFilter === "all" ||
      step.node === agentFilter ||
      (step.node === "supervisor" &&
        step.state_diff?.next_agent === agentFilter);
    const searchOk = stepMatchesSearch(step, trace, queryLower);
    return agentOk && searchOk;
  };

  const toggleStep = (idx: number) => {
    setExpandedSteps((prev) => ({
      ...prev,
      [idx]: prev[idx] === undefined ? false : !prev[idx],
    }));
  };

  const setAllStepsExpanded = (expand: boolean) => {
    if (!activeTrace) return;
    const next: Record<number, boolean> = {};
    activeTrace.steps.forEach((_, idx) => {
      next[idx] = expand;
    });
    setExpandedSteps(next);
  };

  const focusStepFromRibbon = (idx: number) => {
    setExpandedSteps((prev) => ({ ...prev, [idx]: true }));
    setHighlightedStepIdx(idx);
    const el = stepRefs.current[idx];
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  };

  const resetFilters = () => {
    setAgentFilter("all");
    setSearchQuery("");
    setOnlyMatchingSteps(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm">
      <div className="animate-trace-modal flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl ring-1 ring-slate-200">
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900">
              工作台观测与评测中心
            </h2>
            <p className="text-xs text-slate-500">
              多 Agent 实时输入输出轨迹 · 状态流转（State Diff）· 自动化 Eval 与 5 层护栏监控
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void handleExportJson("all")}
              disabled={exporting}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-hospital-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition-colors hover:bg-hospital-700 disabled:opacity-60"
            >
              {exporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              一键导出全量 JSON
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700"
              aria-label="关闭"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex border-b border-slate-200 bg-slate-50 px-5">
          <button
            type="button"
            onClick={() => setTab("traces")}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-xs font-medium transition-colors duration-150",
              tab === "traces"
                ? "border-hospital-600 text-hospital-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            )}
          >
            <Activity className="h-3.5 w-3.5" />
            实时 Agent 轨迹（Trace）
          </button>
          <button
            type="button"
            onClick={() => setTab("eval")}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-xs font-medium transition-colors duration-150",
              tab === "eval"
                ? "border-hospital-600 text-hospital-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            )}
          >
            <FlaskConical className="h-3.5 w-3.5" />
            Eval 评测
          </button>
          <button
            type="button"
            onClick={() => setTab("metrics")}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-xs font-medium transition-colors duration-150",
              tab === "metrics"
                ? "border-hospital-600 text-hospital-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            )}
          >
            <BarChart3 className="h-3.5 w-3.5" />
            监控指标
          </button>
          <button
            type="button"
            onClick={() => setTab("graph")}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-xs font-medium transition-colors duration-150",
              tab === "graph"
                ? "border-hospital-600 text-hospital-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            )}
          >
            <GitBranch className="h-3.5 w-3.5" />
            Supervisor 架构图
          </button>
        </div>

        <div className="chat-scroll flex-1 overflow-y-auto p-5">
          {error && (
            <div className="animate-fade-in mb-4 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {error}
            </div>
          )}

          {exportNotice && (
            <div className="animate-fade-in mb-4 space-y-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{exportNotice}</span>
                <div className="flex items-center gap-1.5">
                  {lastExportJson && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleCopyExportedJson()}
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-300 bg-white px-2 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100/60"
                      >
                        {copiedExport ? (
                          <Check className="h-3 w-3 text-emerald-600" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        {copiedExport ? "已复制" : "复制 JSON"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowExportPreview((v) => !v)}
                        className="rounded-md border border-emerald-300 bg-white px-2 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100/60"
                      >
                        {showExportPreview ? "收起预览" : "预览结构"}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setExportNotice(null);
                      setShowExportPreview(false);
                    }}
                    aria-label="关闭导出提示"
                    className="rounded p-0.5 text-emerald-600 hover:bg-emerald-100"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              {showExportPreview && lastExportJson && (
                <pre className="max-h-56 overflow-auto rounded-lg bg-slate-900 p-3 font-mono text-[10px] leading-relaxed text-slate-100">
                  {lastExportJson}
                </pre>
              )}
            </div>
          )}

          {tab === "traces" && (
            <div key="tab-traces" className="animate-trace-panel space-y-4">
              {/* Top Toolbar: Summary + Chart Toggle + JSON Export + Polling + Manual Refresh */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-slate-600 tabular-nums">
                  共 {traces.length} 条记录
                  {hasActiveFilter && ` · 当前筛选命中 ${filteredTraces.length} 条`}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowTraceCharts((v) => !v)}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition-all duration-200",
                      showTraceCharts
                        ? "border-hospital-500 bg-hospital-50 text-hospital-700"
                        : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                    )}
                  >
                    <BarChart3 className="h-3.5 w-3.5" />
                    {showTraceCharts ? "收起统计图表" : "成功率与耗时图表"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExportJson("all")}
                    disabled={exporting}
                    className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-hospital-200 bg-hospital-50/80 px-2.5 py-1 text-xs font-medium text-hospital-700 transition-colors hover:bg-hospital-100 disabled:opacity-60"
                  >
                    {exporting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    导出全量 JSON
                  </button>
                  {hasActiveFilter && (
                    <button
                      type="button"
                      onClick={() => void handleExportJson("filtered")}
                      disabled={exporting}
                      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
                    >
                      <Download className="h-3 w-3" />
                      导出筛选 JSON
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setLiveTracePolling((v) => !v)}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1 text-xs font-medium transition-all duration-200",
                      liveTracePolling
                        ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                        : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                    )}
                  >
                    <Radio
                      className={cn(
                        "h-3.5 w-3.5",
                        liveTracePolling && "animate-pulse"
                      )}
                    />
                    {liveTracePolling ? "实时轮询中（2s）" : "已暂停轮询"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadTraces(false)}
                    disabled={traceLoading}
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-700 transition-colors hover:bg-slate-50"
                  >
                    <RefreshCw
                      className={cn("h-3 w-3", traceLoading && "animate-spin")}
                    />
                    {traceLoading ? "刷新中…" : "立即刷新"}
                  </button>
                </div>
              </div>

              {/* Filter & Search Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/70 p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 pl-1 text-xs font-medium text-slate-600">
                    <Filter className="h-3.5 w-3.5 text-slate-400" />
                    Agent 类型
                  </span>
                  <div
                    role="tablist"
                    aria-label="按 Agent 类型筛选"
                    className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 p-0.5"
                  >
                    {AGENT_FILTER_OPTIONS.map((opt) => {
                      const active = agentFilter === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => {
                            setAgentFilter(opt.value);
                            setExpandedSteps({});
                          }}
                          className={cn(
                            "shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium tabular-nums transition-all duration-200",
                            active
                              ? "bg-white text-slate-900 shadow-sm"
                              : "text-slate-600 hover:text-slate-900"
                          )}
                        >
                          {opt.label} ({agentCounts[opt.value]})
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-1 items-center justify-end gap-2 sm:min-w-[240px]">
                  <div className="relative w-full max-w-xs">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜索日志关键词、工具名、科室或 Trace ID…"
                      aria-label="搜索 Agent 执行日志"
                      className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-7 text-xs text-slate-800 outline-none transition-colors placeholder:text-slate-400 focus:border-hospital-400 focus:ring-2 focus:ring-hospital-100"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery("")}
                        aria-label="清空搜索"
                        className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>

                  {hasActiveFilter && (
                    <button
                      type="button"
                      onClick={() => setOnlyMatchingSteps((v) => !v)}
                      className={cn(
                        "shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-all duration-200",
                        onlyMatchingSteps
                          ? "border-hospital-500 bg-hospital-50 text-hospital-700"
                          : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                      )}
                    >
                      {onlyMatchingSteps ? "已仅看匹配步骤" : "仅看匹配步骤"}
                    </button>
                  )}
                </div>
              </div>

              {showTraceCharts && (
                <div className="animate-trace-panel rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
                  <AgentPerformanceChartsGrid stats={liveChartStats} compact />
                </div>
              )}

              {traces.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-200 py-10 text-center text-xs text-slate-400">
                  暂无 Trace 记录，请先在工作台发送一条多意图消息（如“头痛两天想挂明天上午的号，阿司匹林和华法林能一起吃吗”）。
                </div>
              ) : filteredTraces.length === 0 ? (
                <div className="animate-trace-panel rounded-xl border border-dashed border-slate-200 py-10 text-center text-xs text-slate-500">
                  <p>当前筛选条件下没有匹配的 Agent 执行链路。</p>
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
                  >
                    重置筛选条件
                  </button>
                </div>
              ) : (
                <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
                  {/* Left: Trace selector list */}
                  <div className="space-y-2 lg:max-h-[56vh] lg:overflow-y-auto lg:pr-1">
                    {filteredTraces.map((tr) => {
                      const selected =
                        activeTrace && tr.trace_id === activeTrace.trace_id;
                      return (
                        <button
                          key={tr.trace_id}
                          type="button"
                          onClick={() => {
                            setSelectedTraceId(tr.trace_id);
                            setExpandedSteps({});
                            setHighlightedStepIdx(null);
                          }}
                          className={cn(
                            "w-full rounded-xl border p-3 text-left text-xs transition-all duration-200 ease-out",
                            selected
                              ? "border-hospital-500 bg-hospital-50/70 ring-1 ring-hospital-200"
                              : "border-slate-200 bg-white hover:-translate-y-0.5 hover:border-slate-300 hover:bg-slate-50"
                          )}
                        >
                          <div className="line-clamp-2 font-medium text-slate-800">
                            {tr.user_message}
                          </div>
                          <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500">
                            <span className="truncate">
                              {tr.agent_path
                                .filter((a) => a !== "supervisor")
                                .map(agentLabel)
                                .join(" → ")}
                            </span>
                            <span className="ml-2 shrink-0 tabular-nums text-slate-400">
                              {tr.latency_ms}ms
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[11px] tabular-nums text-slate-400">
                            <span>
                              风险：{tr.risk_level}
                              {tr.requires_hitl ? " · HITL" : ""}
                            </span>
                            <span>{tr.steps.length} 步</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Right: Selected trace timeline & state transitions */}
                  {activeTrace && (
                    <div
                      key={activeTrace.trace_id}
                      className="animate-trace-panel space-y-4 rounded-xl border border-slate-200 bg-slate-50/50 p-4"
                    >
                      {/* Trace Summary Header */}
                      <div className="rounded-xl border border-slate-200 bg-white p-3.5">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div>
                            <div className="text-[11px] font-medium tabular-nums text-slate-400">
                              Trace {activeTrace.trace_id} · 会话{" "}
                              {activeTrace.session_id.slice(0, 12)}
                            </div>
                            <h3 className="mt-0.5 text-sm font-semibold text-slate-900">
                              {activeTrace.user_message}
                            </h3>
                          </div>
                          <div className="flex items-center gap-2 text-xs tabular-nums text-slate-500">
                            <span className="inline-flex items-center gap-1 font-medium text-slate-700">
                              <Clock className="h-3.5 w-3.5 text-slate-400" />
                              {activeTrace.latency_ms} ms
                            </span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {activeTrace.mode === "llm"
                                ? "DeepSeek LLM"
                                : "规则引擎兜底"}
                            </span>
                          </div>
                        </div>

                        {activeTrace.routing_reason && (
                          <p className="mt-2 text-xs text-slate-600">
                            <span className="font-medium text-slate-700">
                              Supervisor 调度决策：
                            </span>
                            {activeTrace.routing_reason}
                          </p>
                        )}

                        {/* Interactive Visual State-Flow Ribbon */}
                        <div className="mt-3 flex flex-wrap items-center gap-1 rounded-lg bg-slate-50 px-2.5 py-2 text-[11px]">
                          {activeTrace.steps.map((s, idx) => {
                            const meta = statusMeta(s.status);
                            const matched =
                              hasActiveFilter &&
                              stepMatchesFilters(s, activeTrace);
                            return (
                              <div
                                key={`${s.node}-${idx}`}
                                className="flex items-center gap-1"
                              >
                                <button
                                  type="button"
                                  onClick={() => focusStepFromRibbon(idx)}
                                  className={cn(
                                    "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium transition-all duration-150 hover:bg-white hover:text-hospital-700",
                                    matched
                                      ? "bg-hospital-50 text-hospital-700 ring-1 ring-hospital-200"
                                      : "text-slate-700"
                                  )}
                                >
                                  <span
                                    className={cn(
                                      "h-1.5 w-1.5 rounded-full",
                                      meta.dot
                                    )}
                                  />
                                  <span className="whitespace-nowrap">
                                    {stepNodeLabel(s.node)}
                                  </span>
                                  {typeof s.duration_ms === "number" && (
                                    <span className="text-[10px] font-normal tabular-nums text-slate-400">
                                      ({s.duration_ms}ms)
                                    </span>
                                  )}
                                </button>
                                {idx < activeTrace.steps.length - 1 && (
                                  <ArrowRight className="h-3 w-3 text-slate-300" />
                                )}
                              </div>
                            );
                          })}
                        </div>

                        {/* Guardrails & Handoff Blackboard Snapshot */}
                        <div className="mt-3 grid gap-2 sm:grid-cols-2">
                          <div className="rounded-lg border border-slate-100 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
                            <div className="flex items-center gap-1 font-medium text-slate-700">
                              <ShieldAlert className="h-3.5 w-3.5 text-hospital-600" />
                              5 层护栏状态
                            </div>
                            <div className="mt-1 tabular-nums">
                              风险：{activeTrace.risk_level} · PII 脱敏：
                              {activeTrace.guardrails?.pii_redacted_count || 0}{" "}
                              处 · 注入拦截：
                              {activeTrace.guardrails?.prompt_injection_blocked
                                ? "是"
                                : "否"}{" "}
                              · HITL：
                              {activeTrace.requires_hitl ? "已升级" : "否"}
                            </div>
                          </div>

                          <div className="rounded-lg border border-slate-100 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
                            <div className="font-medium text-slate-700">
                              共享 Handoff 上下文（终态）
                            </div>
                            <div className="mt-1 break-all font-mono text-[10px] text-slate-600">
                              {activeTrace.handoff_summary &&
                              Object.keys(activeTrace.handoff_summary).length > 0
                                ? JSON.stringify(activeTrace.handoff_summary)
                                : "无跨专家共享字段"}
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Timeline Controls */}
                      <div className="flex items-center justify-between text-xs text-slate-500">
                        <span className="tabular-nums">
                          节点执行轨迹（共 {activeTrace.steps.length} 步）
                        </span>
                        <div className="flex items-center gap-3">
                          <button
                            type="button"
                            onClick={() => setAllStepsExpanded(true)}
                            className="transition-colors hover:text-slate-900"
                          >
                            展开全部
                          </button>
                          <span aria-hidden="true" className="text-slate-300">
                            /
                          </span>
                          <button
                            type="button"
                            onClick={() => setAllStepsExpanded(false)}
                            className="transition-colors hover:text-slate-900"
                          >
                            折叠全部
                          </button>
                        </div>
                      </div>

                      {/* Step-by-step Trajectory Timeline */}
                      <div className="space-y-2.5">
                        {activeTrace.steps.map((step, idx) => {
                          const stepMatched = stepMatchesFilters(
                            step,
                            activeTrace
                          );
                          if (
                            hasActiveFilter &&
                            onlyMatchingSteps &&
                            !stepMatched
                          ) {
                            return null;
                          }

                          const meta = statusMeta(step.status);
                          const isOpen = expandedSteps[idx] ?? true;
                          const isHighlighted = highlightedStepIdx === idx;
                          const stepToolNames = Array.isArray(
                            step.state_diff?.tools
                          )
                            ? (step.state_diff?.tools as string[])
                            : [];
                          const matchedTools = (
                            activeTrace.tool_calls || []
                          ).filter((tc) => stepToolNames.includes(tc.name));

                          return (
                            <div
                              key={`${activeTrace.trace_id}-${step.node}-${idx}`}
                              ref={(el) => {
                                stepRefs.current[idx] = el;
                              }}
                              style={{
                                animationDelay: `${Math.min(idx, 8) * 35}ms`,
                              }}
                              className={cn(
                                "animate-trace-step rounded-xl border transition-all duration-200",
                                meta.border,
                                isHighlighted
                                  ? "ring-2 ring-hospital-400 ring-offset-1"
                                  : hasActiveFilter && stepMatched
                                    ? "ring-1 ring-hospital-300"
                                    : hasActiveFilter && !stepMatched
                                      ? "opacity-65"
                                      : ""
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => toggleStep(idx)}
                                className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left"
                              >
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-slate-900 text-[10px] font-semibold tabular-nums text-white">
                                    {idx + 1}
                                  </span>
                                  <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-900">
                                      <span>{stepNodeLabel(step.node)}</span>
                                      <span
                                        className={cn(
                                          "text-[11px] font-medium",
                                          meta.textTone
                                        )}
                                      >
                                        · {meta.label}
                                      </span>
                                      {typeof step.duration_ms === "number" && (
                                        <span className="text-[11px] font-normal tabular-nums text-slate-400">
                                          · {step.duration_ms} ms
                                        </span>
                                      )}
                                    </div>
                                    <div className="truncate text-[11px] text-slate-500">
                                      {step.detail}
                                    </div>
                                  </div>
                                </div>
                                <ChevronRight
                                  className={cn(
                                    "h-4 w-4 shrink-0 text-slate-400 transition-transform duration-200",
                                    isOpen && "rotate-90"
                                  )}
                                />
                              </button>

                              <div
                                className="trace-accordion"
                                data-open={isOpen ? "true" : "false"}
                              >
                                <div>
                                  <div className="space-y-2 border-t border-slate-100 px-3.5 py-3 text-xs">
                                    <div className="grid gap-2 md:grid-cols-2">
                                      <div className="rounded-lg bg-slate-50 p-2.5">
                                        <div className="text-[11px] font-semibold text-slate-500">
                                          输入（Input）
                                        </div>
                                        <div className="mt-1 whitespace-pre-wrap break-words text-[11px] text-slate-700">
                                          {step.input_summary || step.detail}
                                        </div>
                                      </div>
                                      <div className="rounded-lg bg-slate-50 p-2.5">
                                        <div className="text-[11px] font-semibold text-slate-500">
                                          输出（Output）
                                        </div>
                                        <div className="mt-1 whitespace-pre-wrap break-words text-[11px] text-slate-700">
                                          {step.output_summary || step.detail}
                                        </div>
                                      </div>
                                    </div>

                                    {step.state_diff &&
                                      Object.keys(step.state_diff).length >
                                        0 && (
                                        <div className="rounded-lg border border-slate-200/80 bg-slate-900 p-2.5 text-[11px] text-slate-100">
                                          <div className="mb-1 text-[11px] font-medium text-slate-400">
                                            状态流转（State Diff / Handoff）
                                          </div>
                                          <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[10px] leading-relaxed">
                                            {JSON.stringify(
                                              step.state_diff,
                                              null,
                                              2
                                            )}
                                          </pre>
                                        </div>
                                      )}

                                    {matchedTools.length > 0 && (
                                      <div className="space-y-1.5">
                                        <div className="flex items-center gap-1 text-[11px] font-medium text-slate-600">
                                          <Wrench className="h-3 w-3 text-hospital-600" />
                                          工具调用明细（{matchedTools.length}）
                                        </div>
                                        {matchedTools.map((tc, tIdx) => (
                                          <div
                                            key={`${tc.name}-${tIdx}`}
                                            className="rounded-lg border border-slate-200 bg-white p-2 text-[11px]"
                                          >
                                            <div className="flex items-center justify-between font-medium text-slate-800">
                                              <span>
                                                {tc.name}（
                                                {JSON.stringify(tc.args)}）
                                              </span>
                                              <span className="text-[10px] tabular-nums text-slate-400">
                                                {tc.status || "ok"}
                                                {tc.duration_ms !== undefined
                                                  ? ` · ${tc.duration_ms}ms`
                                                  : ""}
                                              </span>
                                            </div>
                                            {tc.result && (
                                              <div className="mt-1 whitespace-pre-wrap break-words text-[11px] text-slate-600">
                                                {tc.result}
                                              </div>
                                            )}
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                        })}

                        {hasActiveFilter &&
                          onlyMatchingSteps &&
                          activeTrace.steps.every(
                            (s) => !stepMatchesFilters(s, activeTrace)
                          ) && (
                            <div className="rounded-xl border border-dashed border-slate-200 py-6 text-center text-xs text-slate-500">
                              该 Trace 中没有直接匹配当前筛选的步骤，可关闭「仅看匹配步骤」查看完整链路。
                            </div>
                          )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {tab === "eval" && (
            <div key="tab-eval" className="animate-trace-panel space-y-4">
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

          {tab === "metrics" && (
            <div key="tab-metrics" className="animate-trace-panel space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-slate-600">
                  聚合最近 200 条不可篡改审计日志，观测多 Agent 成功率、耗时对比、P50/P95 延迟与护栏拦截指标。
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleExportJson("all")}
                    disabled={exporting}
                    className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-hospital-200 bg-hospital-50/80 px-2.5 py-1 text-xs font-medium text-hospital-700 transition-colors hover:bg-hospital-100 disabled:opacity-60"
                  >
                    {exporting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    导出全量 JSON 报告
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadMetrics()}
                    disabled={metricsLoading}
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
                  >
                    <RefreshCw
                      className={cn("h-3 w-3", metricsLoading && "animate-spin")}
                    />
                    {metricsLoading ? "刷新中…" : "刷新指标"}
                  </button>
                </div>
              </div>
              {metrics && (
                <>
                  <div className="grid gap-3 sm:grid-cols-4">
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">审计请求总数</div>
                      <div className="mt-1 text-lg font-semibold tabular-nums text-slate-900">
                        {metrics.total_requests}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">整体链路成功率</div>
                      <div className="mt-1 text-lg font-semibold tabular-nums text-emerald-700">
                        {Math.round((metrics.overall_success_rate ?? 1) * 100)}%
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">P50 / P95 延迟</div>
                      <div className="mt-1 text-lg font-semibold tabular-nums text-hospital-700">
                        {metrics.p50_latency_ms} / {metrics.p95_latency_ms} ms
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">PII 脱敏字段数</div>
                      <div className="mt-1 text-lg font-semibold tabular-nums text-emerald-700">
                        {metrics.pii_redacted_total}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">
                        危急 / 注入拦截
                      </div>
                      <div className="mt-1 text-lg font-semibold tabular-nums text-rose-700">
                        {metrics.critical_blocked_count} /{" "}
                        {metrics.prompt_injection_blocked_count}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">HITL 升级数</div>
                      <div className="mt-1 text-lg font-semibold tabular-nums text-amber-700">
                        {metrics.hitl_escalated_count}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">工具报错率</div>
                      <div className="mt-1 text-lg font-semibold tabular-nums text-slate-900">
                        {Math.round(metrics.tool_error_rate * 100)}%
                        <span className="ml-1 text-xs font-normal text-slate-500">
                          ({metrics.tool_error_count}/{metrics.tool_calls_total})
                        </span>
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">LangSmith 追踪</div>
                      <div className="mt-1 truncate text-sm font-semibold text-slate-800">
                        {metrics.tracing_enabled ? "已开启" : "未开启"}
                        <span className="block truncate text-[10px] font-normal text-slate-500">
                          {metrics.langchain_project}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Recharts Multi-Agent Success Rate & Latency Charts */}
                  <AgentPerformanceChartsGrid
                    stats={
                      metrics.agent_stats && metrics.agent_stats.length > 0
                        ? metrics.agent_stats
                        : computeClientAgentStats(traces)
                    }
                    tracesForTrend={traces}
                  />

                  {/* Per-Agent Tabular Breakdown */}
                  <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-[11px] text-slate-500">
                        <tr>
                          <th className="px-3.5 py-2 font-medium">专家 Agent</th>
                          <th className="px-3.5 py-2 font-medium text-right">调用次数</th>
                          <th className="px-3.5 py-2 font-medium text-right">成功</th>
                          <th className="px-3.5 py-2 font-medium text-right">异常/降级</th>
                          <th className="px-3.5 py-2 font-medium text-right">成功率</th>
                          <th className="px-3.5 py-2 font-medium text-right">平均耗时</th>
                          <th className="px-3.5 py-2 font-medium text-right">P95 耗时</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 tabular-nums text-slate-700">
                        {(metrics.agent_stats && metrics.agent_stats.length > 0
                          ? metrics.agent_stats
                          : computeClientAgentStats(traces)
                        ).map((st) => (
                          <tr key={st.agent} className="hover:bg-slate-50/70">
                            <td className="px-3.5 py-2 font-medium text-slate-900">
                              {st.label}
                            </td>
                            <td className="px-3.5 py-2 text-right">{st.calls}</td>
                            <td className="px-3.5 py-2 text-right text-emerald-700">
                              {st.success_count}
                            </td>
                            <td className="px-3.5 py-2 text-right text-rose-600">
                              {st.error_count}
                            </td>
                            <td className="px-3.5 py-2 text-right font-semibold text-hospital-700">
                              {st.calls ? `${(st.success_rate * 100).toFixed(1)}%` : "—"}
                            </td>
                            <td className="px-3.5 py-2 text-right">
                              {st.calls ? `${st.avg_duration_ms} ms` : "—"}
                            </td>
                            <td className="px-3.5 py-2 text-right">
                              {st.calls ? `${st.p95_duration_ms} ms` : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          )}

          {tab === "graph" && (
            <div key="tab-graph" className="animate-trace-panel space-y-3">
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

