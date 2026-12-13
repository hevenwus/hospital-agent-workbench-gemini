"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarClock,
  CheckCircle2,
  Loader2,
  MapPin,
  RefreshCw,
  Search,
  Send,
  Stethoscope,
  Users,
  X,
} from "lucide-react";
import { getDoctorSchedules, updateDoctorDutyStatus } from "@/lib/api";
import type {
  DoctorDutyRecord,
  DoctorScheduleBoardResponse,
  DutyStatus,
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

export function DoctorDutyBoard({
  recommendedDepartment,
  recommendedDoctor,
  doctorToken,
  onSelectDoctor,
  compact = false,
}: {
  recommendedDepartment?: string | null;
  recommendedDoctor?: string | null;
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

  const fetchBoard = useCallback(async (silent = false) => {
    if (silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const data = await getDoctorSchedules();
      setBoard(data);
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
    const t = window.setTimeout(() => setStatusNotice(null), 4500);
    return () => window.clearTimeout(t);
  }, [statusNotice]);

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

      {/* Doctor Cards List / Grid */}
      <div
        className={cn(
          "chat-scroll flex-1 overflow-y-auto",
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

                {/* Patient / Triage quick select action */}
                {onSelectDoctor && (
                  <div className="mt-3 flex justify-end border-t border-slate-100 pt-2.5">
                    <button
                      type="button"
                      onClick={() => onSelectDoctor(doc)}
                      className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-hospital-200 bg-hospital-50 px-2.5 py-1 text-[11px] font-medium text-hospital-700 transition-colors hover:bg-hospital-100"
                    >
                      <Send className="h-3 w-3" />
                      向分诊/预约助手咨询该医生
                    </button>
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
  );
}
