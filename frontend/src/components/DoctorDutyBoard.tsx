"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BarChart3,
  BellRing,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  FileText,
  Loader2,
  MapPin,
  RefreshCw,
  Search,
  Send,
  Stethoscope,
  Users,
  X,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  getDoctorSchedules,
  listMdtInvitations,
  saveMdtMinutes,
  sendMdtInvitation,
  updateDoctorDutyStatus,
  updateMdtInvitationStatus,
} from "@/lib/api";
import type {
  DepartmentSlotLoadStat,
  DoctorDutyRecord,
  DoctorScheduleBoardResponse,
  DutyStatus,
  MdtInvitationRecord,
  MdtInviteStatus,
  MdtUrgency,
  PatientRecord,
} from "@/lib/types";
import { cn } from "@/lib/utils";

const STATUS_OPTIONS: Array<{ value: "all" | DutyStatus; label: string }> = [
  { value: "all", label: "全部状态" },
  { value: "on_duty", label: "当前值班接诊" },
  { value: "consulting", label: "会诊中" },
  { value: "scheduled", label: "按排班出诊" },
];

const DUTY_UPDATE_BUTTONS: Array<{ value: DutyStatus; label: string }> = [
  { value: "on_duty", label: "值班接诊" },
  { value: "consulting", label: "会诊中" },
  { value: "scheduled", label: "按排班" },
];

const DUTY_PRIORITY: Record<DutyStatus, number> = {
  on_duty: 0,
  consulting: 1,
  scheduled: 2,
};

function dutyTone(status: DutyStatus) {
  switch (status) {
    case "on_duty":
      return {
        text: "text-emerald-700",
        surface: "bg-emerald-50 border-emerald-200",
      };
    case "consulting":
      return {
        text: "text-amber-700",
        surface: "bg-amber-50 border-amber-200",
      };
    default:
      return {
        text: "text-slate-600",
        surface: "bg-slate-100 border-slate-200",
      };
  }
}

function formatShortTime(iso?: string) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

const MDT_URGENCY_LABELS: Record<MdtUrgency, string> = {
  routine: "常规会诊",
  urgent: "加急会诊",
  emergency: "急诊绿色通道",
};

const MDT_STATUS_LABELS: Record<MdtInviteStatus, string> = {
  pending: "待响应",
  accepted: "已接收会诊",
  completed: "已完成会诊",
  declined: "已婉拒",
};

function formatDurationSec(seconds?: number | null) {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const sec = Math.max(0, Math.round(seconds));
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}分${rem}秒` : `${min}分钟`;
}

const PERIOD_COLORS: Record<string, string> = {
  上午: "#0284c7",
  下午: "#0d9488",
  "24小时": "#d97706",
};

function loadBarColor(rate: number): string {
  if (rate >= 85) return "#dc2626";
  if (rate >= 70) return "#d97706";
  return "#0284c7";
}

interface SlotTooltipEntry {
  dataKey?: string;
  name?: string;
  value?: number | string;
  color?: string;
  payload?: Record<string, unknown>;
}

function SlotLoadTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: SlotTooltipEntry[];
  label?: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0]?.payload || {};
  return (
    <div className="rounded-lg border border-slate-200 bg-white/95 px-3 py-2 text-[11px] shadow-md backdrop-blur-sm">
      <div className="mb-1.5 font-semibold text-slate-900">{label}</div>
      <div className="space-y-1 tabular-nums">
        {payload.map((entry, idx) => {
          const periodKey = String(entry.dataKey || entry.name || "");
          const booked = row[`${periodKey}_booked`] ?? row.booked_count;
          const total = row[`${periodKey}_total`] ?? row.total_quota;
          const remaining = row[`${periodKey}_remaining`] ?? row.remaining_quota;
          return (
            <div key={`${periodKey}-${idx}`} className="flex items-center justify-between gap-4">
              <span className="inline-flex items-center gap-1.5 text-slate-600">
                <span
                  className="h-2 w-2 rounded-xs"
                  style={{ backgroundColor: entry.color || "#0284c7" }}
                />
                {entry.name}
              </span>
              <span className="font-semibold text-slate-900">
                {entry.value}%
                {booked != null && total != null && (
                  <span className="ml-1.5 font-normal text-slate-500">
                    ({String(booked)}/{String(total)} · 余{String(remaining ?? 0)})
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SlotLoadChartSection({
  stats,
  selectedDept,
  onSelectDept,
  compact,
}: {
  stats: DepartmentSlotLoadStat[];
  selectedDept: string;
  onSelectDept: (dept: string) => void;
  compact: boolean;
}) {
  const [chartOpen, setChartOpen] = useState(true);
  const [chartMode, setChartMode] = useState<"by_period" | "overall">("by_period");
  const [periodFilter, setPeriodFilter] = useState<"all" | "上午" | "下午" | "24小时">("all");

  const availablePeriods = useMemo(() => {
    const order = ["上午", "下午", "24小时"];
    const present = new Set(stats.map((s) => s.time_period));
    return order.filter((p) => present.has(p));
  }, [stats]);

  const filteredStats = useMemo(() => {
    if (periodFilter === "all") return stats;
    return stats.filter((s) => s.time_period === periodFilter);
  }, [stats, periodFilter]);

  const summary = useMemo(() => {
    let totalQuota = 0;
    let totalBooked = 0;
    let peak: DepartmentSlotLoadStat | null = null;
    for (const s of filteredStats) {
      totalQuota += s.total_quota;
      totalBooked += s.booked_count;
      if (!peak || s.registration_rate > peak.registration_rate) {
        peak = s;
      }
    }
    const avgRate = totalQuota > 0 ? Number(((totalBooked / totalQuota) * 100).toFixed(1)) : 0;
    return {
      totalQuota,
      totalBooked,
      remainingQuota: Math.max(0, totalQuota - totalBooked),
      avgRate,
      peak,
    };
  }, [filteredStats]);

  const periodChartData = useMemo(() => {
    const byDept = new Map<string, Record<string, string | number>>();
    for (const s of filteredStats) {
      if (!byDept.has(s.department)) {
        byDept.set(s.department, { department: s.department });
      }
      const row = byDept.get(s.department)!;
      row[s.time_period] = s.registration_rate;
      row[`${s.time_period}_booked`] = s.booked_count;
      row[`${s.time_period}_total`] = s.total_quota;
      row[`${s.time_period}_remaining`] = s.remaining_quota;
    }
    return [...byDept.values()];
  }, [filteredStats]);

  const overallChartData = useMemo(() => {
    const byDept = new Map<
      string,
      { department: string; booked_count: number; total_quota: number }
    >();
    for (const s of filteredStats) {
      const cur = byDept.get(s.department) || {
        department: s.department,
        booked_count: 0,
        total_quota: 0,
      };
      cur.booked_count += s.booked_count;
      cur.total_quota += s.total_quota;
      byDept.set(s.department, cur);
    }
    return [...byDept.values()].map((d) => {
      const rate = d.total_quota > 0 ? Number(((d.booked_count / d.total_quota) * 100).toFixed(1)) : 0;
      return {
        department: d.department,
        overall_rate: rate,
        booked_count: d.booked_count,
        total_quota: d.total_quota,
        remaining_quota: Math.max(0, d.total_quota - d.booked_count),
        color: loadBarColor(rate),
      };
    });
  }, [filteredStats]);

  const periodsToRender = useMemo(() => {
    if (periodFilter === "all") return availablePeriods;
    return availablePeriods.filter((p) => p === periodFilter);
  }, [availablePeriods, periodFilter]);

  if (stats.length === 0) return null;

  return (
    <section
      aria-label="科室与时段挂号率统计"
      className={cn(
        "border-b border-slate-100 bg-white",
        compact ? "px-4 py-3" : "mb-4 rounded-xl border p-4"
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-4 w-4 shrink-0 text-hospital-600" />
          <div>
            <h3 className="text-xs font-semibold text-slate-900">
              科室与时段挂号率 · 实时出诊负载
            </h3>
            <p className="text-[11px] tabular-nums text-slate-500">
              平均负载 {summary.avgRate}% · 已挂 {summary.totalBooked}/{summary.totalQuota} 号源
              {summary.peak &&
                ` · 峰值 ${summary.peak.department} ${summary.peak.time_period} (${summary.peak.registration_rate}%)`}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setChartOpen((v) => !v)}
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
        >
          <span>{chartOpen ? "收起图表" : "展开图表"}</span>
          {chartOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
        </button>
      </div>

      {chartOpen && (
        <div className="mt-3 space-y-2.5">
          {/* Controls & Legend */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="挂号率图表维度切换">
              <button
                type="button"
                role="tab"
                aria-selected={chartMode === "by_period"}
                onClick={() => setChartMode("by_period")}
                className={cn(
                  "rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                  chartMode === "by_period"
                    ? "bg-slate-900 text-white"
                    : "border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                )}
              >
                分时段对比
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={chartMode === "overall"}
                onClick={() => setChartMode("overall")}
                className={cn(
                  "rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                  chartMode === "overall"
                    ? "bg-slate-900 text-white"
                    : "border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                )}
              >
                科室综合负载
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <select
                value={periodFilter}
                onChange={(e) =>
                  setPeriodFilter(e.target.value as "all" | "上午" | "下午" | "24小时")
                }
                aria-label="筛选出诊时段"
                className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 outline-none focus:border-hospital-400"
              >
                <option value="all">全部时段</option>
                {availablePeriods.map((p) => (
                  <option key={p} value={p}>
                    仅看{p}
                  </option>
                ))}
              </select>

              {selectedDept !== "all" && (
                <button
                  type="button"
                  onClick={() => onSelectDept("all")}
                  className="text-[11px] font-medium text-hospital-700 hover:underline"
                >
                  重置科室筛选
                </button>
              )}
            </div>
          </div>

          {/* KPI Strip */}
          <div className="grid grid-cols-3 gap-2 border-y border-slate-100 py-2 text-[11px] tabular-nums">
            <div>
              <div className="text-[10px] text-slate-400">全口径挂号率</div>
              <div
                className={cn(
                  "mt-0.5 text-sm font-semibold",
                  summary.avgRate >= 85
                    ? "text-rose-600"
                    : summary.avgRate >= 70
                    ? "text-amber-700"
                    : "text-hospital-700"
                )}
              >
                {summary.avgRate}%
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">已占 / 剩余号源</div>
              <div className="mt-0.5 text-sm font-semibold text-slate-900">
                {summary.totalBooked} / 余 {summary.remainingQuota}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">高负载预警</div>
              <div className="mt-0.5 truncate text-sm font-semibold text-slate-900">
                {summary.peak
                  ? `${summary.peak.department} ${summary.peak.registration_rate}%`
                  : "—"}
              </div>
            </div>
          </div>

          {/* Recharts BarChart */}
          <div className={compact ? "h-44 w-full min-w-0" : "h-56 w-full min-w-0"}>
            <ResponsiveContainer width="100%" height="100%">
              {chartMode === "by_period" ? (
                <BarChart
                  data={periodChartData}
                  margin={{ top: 14, right: 10, left: -16, bottom: 0 }}
                  onClick={(state) => {
                    const dept = state?.activeLabel;
                    if (typeof dept === "string" && dept) {
                      onSelectDept(selectedDept === dept ? "all" : dept);
                    }
                  }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis
                    dataKey="department"
                    tick={{ fontSize: 11, fill: "#334155", fontWeight: 500 }}
                    axisLine={{ stroke: "#cbd5e1" }}
                    tickLine={false}
                  />
                  <YAxis
                    domain={[0, 100]}
                    tickFormatter={(v) => `${v}%`}
                    tick={{ fontSize: 10, fill: "#64748b" }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <ReferenceLine
                    y={85}
                    stroke="#dc2626"
                    strokeDasharray="4 4"
                    label={{
                      value: "85% 高负载",
                      position: "insideTopRight",
                      fill: "#dc2626",
                      fontSize: 10,
                    }}
                  />
                  <Tooltip content={<SlotLoadTooltip />} />
                  {periodsToRender.map((period) => (
                    <Bar
                      key={period}
                      dataKey={period}
                      name={period}
                      fill={PERIOD_COLORS[period] || "#0284c7"}
                      radius={[4, 4, 0, 0]}
                      maxBarSize={28}
                      className="cursor-pointer"
                    />
                  ))}
                </BarChart>
              ) : (
                <BarChart
                  data={overallChartData}
                  margin={{ top: 18, right: 10, left: -16, bottom: 0 }}
                  onClick={(state) => {
                    const dept = state?.activeLabel;
                    if (typeof dept === "string" && dept) {
                      onSelectDept(selectedDept === dept ? "all" : dept);
                    }
                  }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis
                    dataKey="department"
                    tick={{ fontSize: 11, fill: "#334155", fontWeight: 500 }}
                    axisLine={{ stroke: "#cbd5e1" }}
                    tickLine={false}
                  />
                  <YAxis
                    domain={[0, 100]}
                    tickFormatter={(v) => `${v}%`}
                    tick={{ fontSize: 10, fill: "#64748b" }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <ReferenceLine y={85} stroke="#dc2626" strokeDasharray="4 4" />
                  <Tooltip content={<SlotLoadTooltip />} />
                  <Bar
                    dataKey="overall_rate"
                    name="综合挂号率"
                    radius={[5, 5, 0, 0]}
                    maxBarSize={38}
                    className="cursor-pointer"
                  >
                    {overallChartData.map((entry) => (
                      <Cell key={entry.department} fill={entry.color} />
                    ))}
                    <LabelList
                      dataKey="overall_rate"
                      position="top"
                      formatter={(v: unknown) => `${v ?? 0}%`}
                      style={{ fontSize: "10px", fill: "#334155", fontWeight: 600 }}
                    />
                  </Bar>
                </BarChart>
              )}
            </ResponsiveContainer>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
            <div className="flex flex-wrap items-center gap-3">
              {chartMode === "by_period" ? (
                periodsToRender.map((p) => (
                  <span key={p} className="inline-flex items-center gap-1">
                    <span
                      className="h-2 w-2 rounded-xs"
                      style={{ backgroundColor: PERIOD_COLORS[p] || "#0284c7" }}
                    />
                    {p}
                  </span>
                ))
              ) : (
                <>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-xs bg-sky-600" />
                    正常 (&lt;70%)
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-xs bg-amber-600" />
                    中高 (70%-84%)
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-xs bg-red-600" />
                    高负载 (≥85%)
                  </span>
                </>
              )}
            </div>
            <span>点击柱条可联动筛选下方对应科室医生</span>
          </div>
        </div>
      )}
    </section>
  );
}

export function DoctorDutyBoard({
  recommendedDepartment,
  recommendedDoctor,
  activePatient,
  doctorToken,
  onSelectDoctor,
  compact = false,
}: {
  recommendedDepartment?: string | null;
  recommendedDoctor?: string | null;
  activePatient?: PatientRecord | null;
  doctorToken?: string | null;
  onSelectDoctor?: (doctor: DoctorDutyRecord) => void;
  compact?: boolean;
}) {
  const [board, setBoard] = useState<DoctorScheduleBoardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedDept, setSelectedDept] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | DutyStatus>("all");
  const [search, setSearch] = useState("");
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // MDT consultation invitation state
  const [mdtInvitations, setMdtInvitations] = useState<MdtInvitationRecord[]>(
    []
  );
  const [invitingDocId, setInvitingDocId] = useState<string | null>(null);
  const [updatingInviteId, setUpdatingInviteId] = useState<string | null>(null);
  const [savingMinutesId, setSavingMinutesId] = useState<string | null>(null);
  const [mdtUrgency, setMdtUrgency] = useState<MdtUrgency>("urgent");
  const [mdtReasonInput, setMdtReasonInput] = useState("");
  const [mdtPanelOpen, setMdtPanelOpen] = useState(false);
  const [mdtStatusFilter, setMdtStatusFilter] = useState<
    "all" | MdtInviteStatus
  >("all");
  const [expandedInviteId, setExpandedInviteId] = useState<string | null>(null);
  const [minutesDrafts, setMinutesDrafts] = useState<Record<string, string>>({});
  const [minutesCompleteFlags, setMinutesCompleteFlags] = useState<
    Record<string, boolean>
  >({});
  const [nowTick, setNowTick] = useState(() => Date.now());

  const fetchBoard = useCallback(async (silent = false) => {
    if (silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const [data, mdtRes] = await Promise.all([
        getDoctorSchedules(),
        listMdtInvitations({ limit: 30 }).catch(() => ({
          invitations: [],
          total: 0,
        })),
      ]);
      setBoard(data);
      setMdtInvitations(mdtRes.invitations || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载医生值班排班失败");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchBoard(false);
    const timer = window.setInterval(() => {
      void fetchBoard(true);
    }, 15000);
    return () => window.clearInterval(timer);
  }, [fetchBoard]);

  useEffect(() => {
    if (!recommendedDepartment) return;
    if (board?.departments?.includes(recommendedDepartment)) {
      setSelectedDept(recommendedDepartment);
    }
  }, [recommendedDepartment, board?.departments]);

  useEffect(() => {
    if (!statusNotice) return;
    const t = window.setTimeout(() => setStatusNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [statusNotice]);

  useEffect(() => {
    const hasPending = mdtInvitations.some((x) => x.status === "pending");
    if (!mdtPanelOpen || !hasPending) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [mdtPanelOpen, mdtInvitations]);

  const handleStatusChange = async (
    doctor: DoctorDutyRecord,
    nextStatus: DutyStatus
  ) => {
    if (!doctorToken || updatingId) return;
    if (doctor.duty_status === nextStatus) return;
    setUpdatingId(doctor.doctor_id);
    setError(null);
    try {
      const updated = await updateDoctorDutyStatus(
        doctor.doctor_id,
        { duty_status: nextStatus },
        doctorToken
      );
      setBoard((prev) =>
        prev
          ? {
              ...prev,
              refreshed_at: new Date().toISOString(),
              doctors: prev.doctors.map((d) =>
                d.doctor_id === updated.doctor_id ? updated : d
              ),
            }
          : prev
      );
      setStatusNotice(
        `已更新 ${updated.name}（${updated.department}）当前状态为「${updated.duty_label}」`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新值班状态失败");
    } finally {
      setUpdatingId(null);
    }
  };

  const handleQuickMdtInvite = async (doctor: DoctorDutyRecord) => {
    if (!doctor.accepts_mdt || invitingDocId) return;
    setInvitingDocId(doctor.doctor_id);
    setError(null);
    try {
      const patientSummary = activePatient
        ? `${activePatient.name}（${activePatient.mrn}，${activePatient.gender}/${activePatient.age}岁）· 病史：${
            activePatient.medical_history.slice(0, 2).join("、") || "无"
          }${
            activePatient.allergies.length > 0
              ? ` · 过敏：${activePatient.allergies.join("、")}`
              : ""
          }`
        : recommendedDepartment
        ? `${recommendedDepartment}协同会诊评估患者`
        : "院内疑难病例多学科联动评估";

      const defaultReason = recommendedDepartment
        ? `分诊匹配「${recommendedDepartment}」，申请 ${doctor.name}（${doctor.department}）参与院内 MDT 多学科联合会诊。`
        : `申请 ${doctor.name}（${doctor.department} · ${doctor.consultation_room}）参与院内多学科联合会诊评估。`;

      const created = await sendMdtInvitation(
        doctor.doctor_id,
        {
          patient_id: activePatient?.patient_id || null,
          patient_summary: patientSummary,
          reason: mdtReasonInput.trim() || defaultReason,
          urgency: mdtUrgency,
        },
        doctorToken
      );
      setMdtInvitations((prev) => [created, ...prev]);
      setExpandedInviteId(created.invite_id);
      setMdtPanelOpen(true);
      setStatusNotice(
        `已一键发送院内 MDT 邀请至 ${created.doctor_name}（${created.department} · ${created.consultation_room}），单号 ${created.invite_id}`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "发送 MDT 会诊邀请失败");
    } finally {
      setInvitingDocId(null);
    }
  };

  const handleMdtStatusChange = async (
    inviteId: string,
    nextStatus: MdtInviteStatus
  ) => {
    if (!doctorToken || updatingInviteId) return;
    setUpdatingInviteId(inviteId);
    setError(null);
    try {
      const updated = await updateMdtInvitationStatus(
        inviteId,
        nextStatus,
        doctorToken
      );
      setMdtInvitations((prev) =>
        prev.map((inv) => (inv.invite_id === updated.invite_id ? updated : inv))
      );
      setStatusNotice(
        `MDT 邀请 ${updated.invite_id} 已更新为「${MDT_STATUS_LABELS[updated.status]}」`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新 MDT 会诊状态失败");
    } finally {
      setUpdatingInviteId(null);
    }
  };

  const handleSaveMinutes = async (inv: MdtInvitationRecord) => {
    if (!doctorToken || savingMinutesId) return;
    const draft = (
      minutesDrafts[inv.invite_id] ??
      inv.consultation_minutes ??
      ""
    ).trim();
    if (!draft) {
      setError("请填写会诊纪要后再保存");
      return;
    }
    const markCompleted = Boolean(minutesCompleteFlags[inv.invite_id]);
    setSavingMinutesId(inv.invite_id);
    setError(null);
    try {
      const updated = await saveMdtMinutes(
        inv.invite_id,
        {
          consultation_minutes: draft,
          mark_completed: markCompleted,
        },
        doctorToken
      );
      setMdtInvitations((prev) =>
        prev.map((item) =>
          item.invite_id === updated.invite_id ? updated : item
        )
      );
      setStatusNotice(
        markCompleted
          ? `已保存 ${updated.invite_id} 会诊纪要并标记会诊完成`
          : `已记录 ${updated.invite_id} 多学科会诊纪要`
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存会诊纪要失败");
    } finally {
      setSavingMinutesId(null);
    }
  };

  const doctors = board?.doctors || [];
  const departments = board?.departments || [];

  const summary = useMemo(() => {
    let onDuty = 0;
    let consulting = 0;
    let mdt = 0;
    for (const d of doctors) {
      if (d.duty_status === "on_duty") onDuty += 1;
      if (d.duty_status === "consulting") consulting += 1;
      if (d.accepts_mdt) mdt += 1;
    }
    return { total: doctors.length, onDuty, consulting, mdt };
  }, [doctors]);

  const mdtTrackingStats = useMemo(() => {
    let pending = 0;
    let accepted = 0;
    let completed = 0;
    let declined = 0;
    let respSum = 0;
    let respCount = 0;
    for (const inv of mdtInvitations) {
      if (inv.status === "pending") pending += 1;
      else if (inv.status === "accepted") accepted += 1;
      else if (inv.status === "completed") completed += 1;
      else if (inv.status === "declined") declined += 1;
      if (typeof inv.response_seconds === "number") {
        respSum += inv.response_seconds;
        respCount += 1;
      }
    }
    return {
      total: mdtInvitations.length,
      pending,
      accepted,
      completed,
      declined,
      avgResponseSeconds: respCount ? Math.round(respSum / respCount) : null,
    };
  }, [mdtInvitations]);

  const filteredMdtInvitations = useMemo(() => {
    if (mdtStatusFilter === "all") return mdtInvitations;
    return mdtInvitations.filter((x) => x.status === mdtStatusFilter);
  }, [mdtInvitations, mdtStatusFilter]);

  const filteredDoctors = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = doctors.filter((doc) => {
      if (selectedDept !== "all" && doc.department !== selectedDept) {
        return false;
      }
      if (statusFilter !== "all" && doc.duty_status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      const hay = [
        doc.doctor_id,
        doc.name,
        doc.title,
        doc.department,
        doc.specialty,
        doc.consultation_room,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });

    return list.slice().sort((a, b) => {
      const aMatch =
        (recommendedDoctor && a.name === recommendedDoctor ? 2 : 0) +
        (recommendedDepartment && a.department === recommendedDepartment
          ? 1
          : 0);
      const bMatch =
        (recommendedDoctor && b.name === recommendedDoctor ? 2 : 0) +
        (recommendedDepartment && b.department === recommendedDepartment
          ? 1
          : 0);
      if (aMatch !== bMatch) return bMatch - aMatch;
      return DUTY_PRIORITY[a.duty_status] - DUTY_PRIORITY[b.duty_status];
    });
  }, [
    doctors,
    selectedDept,
    statusFilter,
    search,
    recommendedDepartment,
    recommendedDoctor,
  ]);

  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-col bg-white",
        compact ? "" : "mx-auto w-full max-w-5xl rounded-2xl border border-slate-200 p-5 shadow-sm"
      )}
    >
      {/* Board Header */}
      <div
        className={cn(
          "flex flex-wrap items-start justify-between gap-3 border-b border-slate-200",
          compact ? "px-4 py-3" : "pb-4"
        )}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Stethoscope className="h-4 w-4 shrink-0 text-hospital-600" />
            <h2 className="text-sm font-semibold text-slate-900">
              实时医生值班与会诊排班看板
            </h2>
          </div>
          <p className="mt-1 text-[11px] tabular-nums text-slate-500">
            值班接诊 {summary.onDuty} · 会诊中 {summary.consulting} · 支持 MDT 会诊{" "}
            {summary.mdt}/{summary.total}
            {board?.refreshed_at && ` · 更新于 ${formatShortTime(board.refreshed_at)}`}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void fetchBoard(true)}
          disabled={refreshing || loading}
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
        >
          <RefreshCw
            className={cn("h-3 w-3", (refreshing || loading) && "animate-spin")}
          />
          刷新排班
        </button>
      </div>

      {/* Scrollable body in compact drawer mode so chart + filters + doctor cards never clip */}
      <div className={cn(compact ? "chat-scroll flex-1 overflow-y-auto" : "flex flex-col")}>
        {/* Triage Agent Match Banner */}
        {(recommendedDepartment || recommendedDoctor) && (
          <div
            className={cn(
              "flex items-center justify-between gap-2 border-b border-hospital-200 bg-hospital-50/70 text-xs text-hospital-900",
              compact ? "px-4 py-2" : "mt-3 rounded-xl border px-3.5 py-2.5"
            )}
          >
            <div className="min-w-0">
              <span className="font-semibold">分诊 Agent 实时匹配：</span>
              <span>
                {recommendedDepartment || "匹配科室"}
                {recommendedDoctor ? ` · 优先推荐 ${recommendedDoctor}` : ""}
              </span>
            </div>
            {selectedDept !== "all" && (
              <button
                type="button"
                onClick={() => setSelectedDept("all")}
                className="shrink-0 whitespace-nowrap text-[11px] font-medium text-hospital-700 underline-offset-2 hover:underline"
              >
                查看全部科室
              </button>
            )}
          </div>
        )}

        {/* Filter & Search Toolbar */}
        <div
          className={cn(
            "space-y-2.5 border-b border-slate-100 bg-slate-50/60",
            compact ? "px-4 py-3" : "my-4 rounded-xl border p-3"
          )}
        >
        <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="按科室筛选医生">
          <button
            type="button"
            role="tab"
            aria-selected={selectedDept === "all"}
            onClick={() => setSelectedDept("all")}
            className={cn(
              "shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
              selectedDept === "all"
                ? "bg-hospital-600 text-white"
                : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
            )}
          >
            全部科室
          </button>
          {departments.map((dept) => {
            const active = selectedDept === dept;
            const isTriageTarget = recommendedDepartment === dept;
            return (
              <button
                key={dept}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSelectedDept(dept)}
                className={cn(
                  "shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-hospital-600 text-white"
                    : isTriageTarget
                    ? "border border-hospital-300 bg-hospital-50 text-hospital-800 hover:bg-hospital-100"
                    : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
                )}
              >
                {dept}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[160px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜医生、专长或诊室…"
              aria-label="搜索值班医生或专长"
              className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-7 text-xs text-slate-800 outline-none placeholder:text-slate-400 focus:border-hospital-400"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label="清空医生搜索"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "all" | DutyStatus)}
            aria-label="按在岗状态筛选"
            className="shrink-0 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 outline-none focus:border-hospital-400"
          >
            {STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* MDT Quick Config & Invitation Log Bar */}
        <div className="space-y-2 border-t border-slate-200/80 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] text-slate-600">
              <BellRing className="h-3.5 w-3.5 text-indigo-600" />
              <span className="font-medium text-slate-800">MDT 紧急度：</span>
              <select
                value={mdtUrgency}
                onChange={(e) => setMdtUrgency(e.target.value as MdtUrgency)}
                aria-label="MDT 会诊紧急度"
                className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 outline-none focus:border-indigo-400"
              >
                <option value="routine">常规会诊</option>
                <option value="urgent">加急会诊</option>
                <option value="emergency">急诊绿色通道</option>
              </select>
            </div>
            <button
              type="button"
              onClick={() => setMdtPanelOpen((v) => !v)}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 tabular-nums hover:bg-slate-100"
            >
              <span>
                会诊追踪与纪要 ({mdtTrackingStats.total}
                {mdtTrackingStats.pending > 0
                  ? ` · 待响应 ${mdtTrackingStats.pending}`
                  : ""}
                )
              </span>
              {mdtPanelOpen ? (
                <ChevronUp className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
            </button>
          </div>

          <input
            type="text"
            value={mdtReasonInput}
            onChange={(e) => setMdtReasonInput(e.target.value)}
            placeholder={
              activePatient
                ? `MDT 事由（已关联 ${activePatient.name} ${activePatient.mrn}，留空自动生成）`
                : "填写 MDT 会诊事由/摘要（选填，留空可一键快捷发送）"
            }
            aria-label="MDT 会诊邀请事由"
            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-800 outline-none placeholder:text-slate-400 focus:border-indigo-400"
          />

          {mdtPanelOpen && (
            <div className="space-y-2 rounded-lg border border-slate-200 bg-white p-2.5">
              {/* Real-time MDT Response Telemetry Strip & Status Filter */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2 text-[11px] tabular-nums">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-500">
                  <span>待响应 {mdtTrackingStats.pending}</span>
                  <span aria-hidden="true">·</span>
                  <span>已接收 {mdtTrackingStats.accepted}</span>
                  <span aria-hidden="true">·</span>
                  <span>已完成 {mdtTrackingStats.completed}</span>
                  {mdtTrackingStats.avgResponseSeconds !== null && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        平均响应{" "}
                        {formatDurationSec(mdtTrackingStats.avgResponseSeconds)}
                      </span>
                    </>
                  )}
                </div>
                <div
                  role="tablist"
                  aria-label="按会诊响应状态筛选"
                  className="flex flex-wrap items-center gap-1"
                >
                  {(
                    [
                      { value: "all", label: "全部" },
                      { value: "pending", label: "待响应" },
                      { value: "accepted", label: "会诊中" },
                      { value: "completed", label: "已完成" },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.value}
                      type="button"
                      role="tab"
                      aria-selected={mdtStatusFilter === tab.value}
                      onClick={() => setMdtStatusFilter(tab.value)}
                      className={cn(
                        "shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                        mdtStatusFilter === tab.value
                          ? "bg-slate-900 text-white"
                          : "text-slate-600 hover:bg-slate-100"
                      )}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="max-h-72 space-y-2 overflow-y-auto pr-0.5">
                {filteredMdtInvitations.length === 0 ? (
                  <div className="py-4 text-center text-[11px] text-slate-400">
                    {mdtInvitations.length === 0
                      ? "暂无已发送的院内 MDT 会诊邀请，可点击下方支持 MDT 医生卡片的一键邀请按钮发起。"
                      : "当前状态筛选下暂无 MDT 会诊邀请。"}
                  </div>
                ) : (
                  filteredMdtInvitations.map((inv) => {
                    const isExpanded = expandedInviteId === inv.invite_id;
                    const createdMs = Date.parse(inv.created_at || "");
                    const liveWaitSec =
                      inv.status === "pending" && Number.isFinite(createdMs)
                        ? Math.max(0, Math.round((nowTick - createdMs) / 1000))
                        : null;
                    const step2Done = inv.status !== "pending";
                    const step3Done = inv.status === "completed";
                    const minutesValue =
                      minutesDrafts[inv.invite_id] ??
                      inv.consultation_minutes ??
                      "";
                    const markCompleted =
                      minutesCompleteFlags[inv.invite_id] ?? false;

                    return (
                      <div
                        key={inv.invite_id}
                        className="border-b border-slate-100 pb-2 text-[11px] last:border-b-0 last:pb-0"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1 tabular-nums">
                          <span className="font-medium text-slate-900">
                            {inv.doctor_name} · {inv.department}
                          </span>
                          <span className="text-[10px] text-slate-500">
                            {MDT_URGENCY_LABELS[inv.urgency]} ·{" "}
                            <span
                              className={cn(
                                "font-medium",
                                inv.status === "accepted" ||
                                  inv.status === "completed"
                                  ? "text-emerald-700"
                                  : inv.status === "declined"
                                  ? "text-rose-700"
                                  : "text-indigo-700"
                              )}
                            >
                              {MDT_STATUS_LABELS[inv.status]}
                            </span>
                          </span>
                        </div>

                        {/* Real-time 3-step progress indicator */}
                        <div className="mt-1.5 grid grid-cols-3 gap-1 text-[10px] tabular-nums">
                          <div className="border-t-2 border-indigo-500 pt-1 text-slate-700">
                            1. 已派发 {formatShortTime(inv.created_at)}
                          </div>
                          <div
                            className={cn(
                              "border-t-2 pt-1",
                              inv.status === "declined"
                                ? "border-rose-500 text-rose-700"
                                : step2Done
                                ? "border-emerald-500 text-emerald-700"
                                : "border-slate-200 text-slate-400"
                            )}
                          >
                            {inv.status === "declined"
                              ? `2. 已婉拒 ${formatShortTime(inv.responded_at || undefined)}`
                              : step2Done
                              ? `2. 已响应 (${formatDurationSec(inv.response_seconds)})`
                              : `2. 等待响应 (${formatDurationSec(liveWaitSec)})`}
                          </div>
                          <div
                            className={cn(
                              "border-t-2 pt-1",
                              step3Done
                                ? "border-emerald-600 text-emerald-800"
                                : "border-slate-200 text-slate-400"
                            )}
                          >
                            {step3Done
                              ? `3. 已完成 ${formatShortTime(inv.completed_at || undefined)}`
                              : "3. 待结案纪要"}
                          </div>
                        </div>

                        <div className="mt-1 text-[10px] text-slate-600">
                          {inv.patient_summary}
                        </div>

                        {inv.consultation_minutes && !isExpanded && (
                          <div className="mt-1 line-clamp-1 text-[10px] text-slate-700">
                            <span className="font-medium text-hospital-700">
                              会诊纪要：
                            </span>
                            {inv.consultation_minutes}
                          </div>
                        )}

                        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[10px] tabular-nums text-slate-400">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="h-3 w-3" />
                            {inv.invite_id} · 发起人：{inv.invited_by}
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            {doctorToken && inv.status === "pending" && (
                              <>
                                <button
                                  type="button"
                                  disabled={updatingInviteId === inv.invite_id}
                                  onClick={() =>
                                    void handleMdtStatusChange(
                                      inv.invite_id,
                                      "accepted"
                                    )
                                  }
                                  className="shrink-0 whitespace-nowrap font-medium text-emerald-700 hover:underline disabled:opacity-60"
                                >
                                  接收会诊
                                </button>
                                <button
                                  type="button"
                                  disabled={updatingInviteId === inv.invite_id}
                                  onClick={() =>
                                    void handleMdtStatusChange(
                                      inv.invite_id,
                                      "declined"
                                    )
                                  }
                                  className="shrink-0 whitespace-nowrap font-medium text-rose-600 hover:underline disabled:opacity-60"
                                >
                                  婉拒
                                </button>
                              </>
                            )}
                            {doctorToken && inv.status === "accepted" && (
                              <button
                                type="button"
                                disabled={updatingInviteId === inv.invite_id}
                                onClick={() =>
                                  void handleMdtStatusChange(
                                    inv.invite_id,
                                    "completed"
                                  )
                                }
                                className="shrink-0 whitespace-nowrap font-medium text-emerald-700 hover:underline disabled:opacity-60"
                              >
                                标记完成
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedInviteId((prev) =>
                                  prev === inv.invite_id ? null : inv.invite_id
                                )
                              }
                              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium text-indigo-700 hover:underline"
                            >
                              <FileText className="h-3 w-3" />
                              {isExpanded ? "收起纪要" : "响应轨迹与纪要"}
                            </button>
                          </div>
                        </div>

                        {/* Expanded Response Timeline & Consultation Minutes Panel */}
                        {isExpanded && (
                          <div className="mt-2 space-y-2 border-t border-slate-100 pt-2 text-[11px]">
                            <div className="text-[10px] text-slate-600">
                              <span className="font-medium text-slate-700">
                                会诊事由：
                              </span>
                              {inv.reason}
                            </div>

                            {inv.timeline && inv.timeline.length > 0 && (
                              <div className="space-y-1">
                                <div className="text-[10px] font-semibold text-slate-700">
                                  实时响应轨迹 ({inv.timeline.length})
                                </div>
                                <div className="space-y-1 border-t border-slate-100 pt-1">
                                  {inv.timeline.map((evt) => (
                                    <div
                                      key={evt.event_id}
                                      className="flex items-start justify-between gap-2 text-[10px] tabular-nums text-slate-600"
                                    >
                                      <span className="min-w-0">
                                        <span className="font-medium text-slate-800">
                                          {evt.actor}
                                        </span>
                                        {" · "}
                                        {evt.note}
                                      </span>
                                      <span className="shrink-0 text-slate-400">
                                        {formatShortTime(evt.timestamp)}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}

                            <div className="space-y-1.5 border-t border-slate-100 pt-1.5">
                              <div className="flex items-center justify-between text-[10px] tabular-nums">
                                <span className="font-semibold text-slate-700">
                                  MDT 会诊纪要记录
                                </span>
                                {inv.minutes_author && inv.minutes_updated_at && (
                                  <span className="text-slate-400">
                                    {inv.minutes_author} ·{" "}
                                    {formatShortTime(inv.minutes_updated_at)}
                                  </span>
                                )}
                              </div>

                              {doctorToken ? (
                                <div className="space-y-1.5">
                                  <textarea
                                    rows={3}
                                    value={minutesValue}
                                    onChange={(e) =>
                                      setMinutesDrafts((prev) => ({
                                        ...prev,
                                        [inv.invite_id]: e.target.value,
                                      }))
                                    }
                                    placeholder="录入多学科联合会诊结论、用药/检查调整建议及随访计划…"
                                    className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[11px] text-slate-800 outline-none focus:border-indigo-400 focus:bg-white"
                                  />
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <label className="inline-flex cursor-pointer items-center gap-1 text-[10px] text-slate-600">
                                      <input
                                        type="checkbox"
                                        checked={markCompleted}
                                        onChange={(e) =>
                                          setMinutesCompleteFlags((prev) => ({
                                            ...prev,
                                            [inv.invite_id]: e.target.checked,
                                          }))
                                        }
                                        className="h-3 w-3 rounded border-slate-300 text-indigo-600"
                                      />
                                      保存纪要并标记会诊完成
                                    </label>
                                    <button
                                      type="button"
                                      disabled={
                                        savingMinutesId === inv.invite_id
                                      }
                                      onClick={() => void handleSaveMinutes(inv)}
                                      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-slate-900 px-2.5 py-1 text-[10px] font-medium text-white hover:bg-slate-800 disabled:opacity-60"
                                    >
                                      {savingMinutesId === inv.invite_id && (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                      )}
                                      保存会诊纪要
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <div className="whitespace-pre-wrap rounded-md bg-slate-50 px-2.5 py-2 text-[11px] leading-relaxed text-slate-700">
                                  {inv.consultation_minutes ||
                                    "会诊医师尚未录入正式纪要（请登录医生审方台记录会诊意见）。"}
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {statusNotice && (
        <div
          className={cn(
            "flex items-center gap-1.5 border border-emerald-200 bg-emerald-50 text-xs text-emerald-800",
            compact ? "mx-4 mt-2 rounded-lg px-3 py-2" : "mb-3 rounded-xl px-3.5 py-2"
          )}
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
          <span>{statusNotice}</span>
        </div>
      )}

      {error && (
        <div
          className={cn(
            "border border-rose-200 bg-rose-50 text-xs text-rose-700",
            compact ? "mx-4 mt-2 rounded-lg px-3 py-2" : "mb-3 rounded-xl px-3.5 py-2"
          )}
        >
          {error}
        </div>
      )}

      {/* Department & Time-Slot Registration Rate Recharts Dashboard */}
      <SlotLoadChartSection
        stats={board?.slot_load_stats || []}
        selectedDept={selectedDept}
        onSelectDept={setSelectedDept}
        compact={compact}
      />

      {/* Doctor Cards List / Grid */}
      <div
        className={cn(
          compact ? "space-y-2.5 p-4" : "grid gap-3 md:grid-cols-2"
        )}
      >
        {loading && doctors.length === 0 ? (
          <div className="col-span-full flex items-center justify-center py-10 text-xs text-slate-400">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            正在同步 HIS 实时排班…
          </div>
        ) : filteredDoctors.length === 0 ? (
          <div className="col-span-full rounded-xl border border-dashed border-slate-200 py-10 text-center text-xs text-slate-400">
            当前筛选条件下暂无匹配的值班或会诊医生
          </div>
        ) : (
          filteredDoctors.map((doc) => {
            const tone = dutyTone(doc.duty_status);
            const isRecommendedDoctor =
              Boolean(recommendedDoctor) && doc.name === recommendedDoctor;
            const isRecommendedDept =
              Boolean(recommendedDepartment) &&
              doc.department === recommendedDepartment;
            const highlighted = isRecommendedDoctor || isRecommendedDept;

            return (
              <div
                key={doc.doctor_id}
                className={cn(
                  "rounded-xl border p-3.5 text-xs transition-colors",
                  highlighted
                    ? "border-hospital-400 bg-hospital-50/40 ring-1 ring-hospital-200"
                    : "border-slate-200 bg-white hover:border-slate-300"
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-slate-900">
                        {doc.name}
                      </span>
                      <span className="text-slate-500">
                        · {doc.title} · {doc.doctor_id}
                      </span>
                      {isRecommendedDoctor && (
                        <span className="rounded-md bg-hospital-600 px-1.5 py-0.5 text-[10px] font-medium text-white">
                          分诊推荐
                        </span>
                      )}
                      {!isRecommendedDoctor && isRecommendedDept && (
                        <span className="rounded-md border border-hospital-300 bg-white px-1.5 py-0.5 text-[10px] font-medium text-hospital-700">
                          匹配科室
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-600">
                      <span className="font-medium text-hospital-700">
                        {doc.department}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1">
                        <MapPin className="h-3 w-3 text-slate-400" />
                        {doc.consultation_room}
                      </span>
                    </div>
                  </div>

                  <span
                    className={cn(
                      "shrink-0 whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-medium",
                      tone.surface,
                      tone.text
                    )}
                  >
                    {doc.duty_label}
                  </span>
                </div>

                <p className="mt-2 leading-relaxed text-[11px] text-slate-600">
                  擅长：{doc.specialty}
                </p>

                <div className="mt-2 space-y-1 text-[11px] text-slate-500">
                  <div className="flex items-center gap-1.5">
                    <CalendarClock className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <span>排班：{doc.schedule}</span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                    <span>
                      可约号源 ({doc.available_slots.length})：
                      <span className="font-medium text-slate-800">
                        {doc.available_slots.length > 0
                          ? doc.available_slots.join("、")
                          : "暂无号源"}
                      </span>
                    </span>
                    {doc.accepts_mdt && (
                      <span className="inline-flex items-center gap-1 text-slate-600">
                        <Users className="h-3 w-3 text-hospital-600" />
                        支持 MDT 会诊
                      </span>
                    )}
                  </div>
                </div>

                {/* Quick Triage & One-Click MDT Consultation Actions */}
                {(onSelectDoctor || doc.accepts_mdt) && (
                  <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-2.5">
                    {doc.accepts_mdt && (
                      <button
                        type="button"
                        disabled={invitingDocId === doc.doctor_id}
                        onClick={() => void handleQuickMdtInvite(doc)}
                        className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-60"
                      >
                        {invitingDocId === doc.doctor_id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <BellRing className="h-3 w-3" />
                        )}
                        一键发送 MDT 会诊邀请
                      </button>
                    )}
                    {onSelectDoctor && (
                      <button
                        type="button"
                        onClick={() => onSelectDoctor(doc)}
                        className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-hospital-200 bg-hospital-50 px-2.5 py-1 text-[11px] font-medium text-hospital-700 transition-colors hover:bg-hospital-100"
                      >
                        <Send className="h-3 w-3" />
                        向分诊/预约助手咨询该医生
                      </button>
                    )}
                  </div>
                )}

                {/* Doctor Workbench real-time duty status switch */}
                {doctorToken && (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
                    <span className="text-[11px] text-slate-500">
                      实时调度状态切换：
                    </span>
                    <div className="flex items-center gap-1">
                      {DUTY_UPDATE_BUTTONS.map((btn) => {
                        const isCurrent = doc.duty_status === btn.value;
                        const isBusy = updatingId === doc.doctor_id;
                        return (
                          <button
                            key={btn.value}
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleStatusChange(doc, btn.value)}
                            className={cn(
                              "shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-60",
                              isCurrent
                                ? "bg-slate-900 text-white"
                                : "border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                            )}
                          >
                            {btn.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
      </div>
    </div>
  );
}
