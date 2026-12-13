"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  CalendarDays,
  CheckCircle2,
  ClipboardList,
  Download,
  Edit3,
  FileJson,
  FilePlus2,
  FileText,
  Loader2,
  Plus,
  Search,
  Send,
  UserRound,
  X,
} from "lucide-react";
import {
  addPatientVisit,
  createPatient,
  exportPatientReport,
  listPatients,
  updatePatient,
} from "@/lib/api";
import {
  downloadPatientSummaryPdf,
  downloadStructuredPatientJson,
  downloadStructuredPatientMarkdown,
} from "@/lib/exportPatientReport";
import type { PatientRecord } from "@/lib/types";
import { cn } from "@/lib/utils";

function parseTagInput(raw: string): string[] {
  return raw
    .split(/[,，、;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function PatientRecordsPanel({
  activePatientId,
  onSelectPatient,
  onLinkToChat,
}: {
  activePatientId?: string | null;
  onSelectPatient?: (patient: PatientRecord | null) => void;
  onLinkToChat?: (patient: PatientRecord) => void;
}) {
  const [patients, setPatients] = useState<PatientRecord[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(
    activePatientId || null
  );
  const [mode, setMode] = useState<"list" | "detail" | "create">("list");

  // Create patient form state
  const [newName, setNewName] = useState("");
  const [newMrn, setNewMrn] = useState("");
  const [newGender, setNewGender] = useState<"男" | "女" | "未知">("女");
  const [newAge, setNewAge] = useState("42");
  const [newHistory, setNewHistory] = useState("");
  const [newAllergies, setNewAllergies] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [initDept, setInitDept] = useState("");
  const [initDoctor, setInitDoctor] = useState("");
  const [initComplaint, setInitComplaint] = useState("");
  const [initDiagnosis, setInitDiagnosis] = useState("");
  const [initPlan, setInitPlan] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [exporting, setExporting] = useState<"pdf" | "json" | "md" | null>(null);

  // Edit patient medical history / allergies state
  const [editingProfile, setEditingProfile] = useState(false);
  const [editHistory, setEditHistory] = useState("");
  const [editAllergies, setEditAllergies] = useState("");
  const [editNotes, setEditNotes] = useState("");

  // Add visit form state
  const [addingVisit, setAddingVisit] = useState(false);
  const [visitDate, setVisitDate] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
  const [visitDept, setVisitDept] = useState("心内科");
  const [visitDoctor, setVisitDoctor] = useState("");
  const [visitComplaint, setVisitComplaint] = useState("");
  const [visitDiagnosis, setVisitDiagnosis] = useState("");
  const [visitPlan, setVisitPlan] = useState("");

  const fetchPatients = useCallback(async (q: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await listPatients(q);
      setPatients(res.patients || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载患者病历档案失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchPatients(search);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [search, fetchPatients]);

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const selectedPatient =
    patients.find((p) => p.patient_id === selectedId) || null;

  const openDetail = (patient: PatientRecord) => {
    setSelectedId(patient.patient_id);
    setEditHistory(patient.medical_history.join("、"));
    setEditAllergies(patient.allergies.join("、"));
    setEditNotes(patient.notes || "");
    setEditingProfile(false);
    setAddingVisit(false);
    setMode("detail");
    onSelectPatient?.(patient);
  };

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const hasVisit =
        initDept.trim() && initComplaint.trim() && initDiagnosis.trim();
      const created = await createPatient({
        name: newName.trim(),
        mrn: newMrn.trim() || null,
        gender: newGender,
        age: Math.max(0, Math.min(130, Number(newAge) || 35)),
        medical_history: parseTagInput(newHistory),
        allergies: parseTagInput(newAllergies),
        notes: newNotes.trim() || null,
        initial_visit: hasVisit
          ? {
              department: initDept.trim(),
              doctor_name: initDoctor.trim() || "接诊医师",
              chief_complaint: initComplaint.trim(),
              diagnosis: initDiagnosis.trim(),
              treatment_plan: initPlan.trim(),
            }
          : null,
      });
      setPatients((prev) => [created, ...prev]);
      setNewName("");
      setNewMrn("");
      setNewHistory("");
      setNewAllergies("");
      setNewNotes("");
      setInitDept("");
      setInitDoctor("");
      setInitComplaint("");
      setInitDiagnosis("");
      setInitPlan("");
      setNotice(`已建立患者「${created.name}」病历档案（${created.mrn}）`);
      openDetail(created);
    } catch (e) {
      setError(e instanceof Error ? e.message : "新建病历档案失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedPatient || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const updated = await updatePatient(selectedPatient.patient_id, {
        medical_history: parseTagInput(editHistory),
        allergies: parseTagInput(editAllergies),
        notes: editNotes.trim() || null,
      });
      setPatients((prev) =>
        prev.map((p) => (p.patient_id === updated.patient_id ? updated : p))
      );
      setEditingProfile(false);
      onSelectPatient?.(updated);
      setNotice("病史与过敏史信息已更新");
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新病历信息失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddVisit = async (e: FormEvent) => {
    e.preventDefault();
    if (
      !selectedPatient ||
      !visitDept.trim() ||
      !visitComplaint.trim() ||
      !visitDiagnosis.trim() ||
      submitting
    ) {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const updated = await addPatientVisit(selectedPatient.patient_id, {
        visit_date: visitDate || null,
        department: visitDept.trim(),
        doctor_name: visitDoctor.trim() || "接诊医师",
        chief_complaint: visitComplaint.trim(),
        diagnosis: visitDiagnosis.trim(),
        treatment_plan: visitPlan.trim(),
      });
      setPatients((prev) =>
        prev.map((p) => (p.patient_id === updated.patient_id ? updated : p))
      );
      setVisitComplaint("");
      setVisitDiagnosis("");
      setVisitPlan("");
      setAddingVisit(false);
      onSelectPatient?.(updated);
      setNotice(`已录入 ${updated.name} 的新诊疗记录`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "录入诊疗记录失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleExport = async (
    patient: PatientRecord,
    format: "pdf" | "json" | "md"
  ) => {
    if (exporting) return;
    setExporting(format);
    setError(null);
    try {
      const report = await exportPatientReport(patient.patient_id);
      if (format === "pdf") {
        downloadPatientSummaryPdf(report);
        setNotice(`已导出 ${patient.name}（${patient.mrn}）完整病历与诊疗摘要 PDF`);
      } else if (format === "json") {
        downloadStructuredPatientJson(report);
        setNotice(`已导出 ${patient.name}（${patient.mrn}）结构化病历报告 JSON`);
      } else {
        downloadStructuredPatientMarkdown(report);
        setNotice(`已导出 ${patient.name}（${patient.mrn}）病历诊疗摘要 Markdown`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "导出患者病历报告失败");
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      {/* Top Action Header */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5">
        {mode === "list" ? (
          <>
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
              <ClipboardList className="h-3.5 w-3.5 text-hospital-600" />
              <span>患者病历档案 ({patients.length})</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setMode("create");
              }}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-hospital-600 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-hospital-700"
            >
              <FilePlus2 className="h-3 w-3" />
              新建档案
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setMode("list");
              }}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowLeft className="h-3 w-3" />
              返回列表
            </button>
            <span className="truncate text-xs font-semibold text-slate-800">
              {mode === "create"
                ? "新建患者病历档案"
                : selectedPatient?.name || "档案详情"}
            </span>
          </>
        )}
      </div>

      {notice && (
        <div className="mx-3 mt-2 flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] text-emerald-800">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
          <span className="min-w-0 truncate">{notice}</span>
        </div>
      )}

      {error && (
        <div className="mx-3 mt-2 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700">
          {error}
        </div>
      )}

      {/* List Mode: Search + Patient Directory */}
      {mode === "list" && (
        <>
          <div className="border-b border-slate-100 px-3 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜姓名、病历号、病史、过敏史…"
                aria-label="检索患者病历档案"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-7 text-xs text-slate-800 outline-none placeholder:text-slate-400 focus:border-hospital-400 focus:bg-white"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="清空病历检索"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          <div className="chat-scroll flex-1 space-y-2 overflow-y-auto p-2.5">
            {loading && patients.length === 0 ? (
              <div className="flex items-center justify-center py-8 text-xs text-slate-400">
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                加载病历库…
              </div>
            ) : patients.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 px-3 py-8 text-center text-xs text-slate-400">
                未检索到匹配的病历档案
              </div>
            ) : (
              patients.map((p) => {
                const isLinked = activePatientId === p.patient_id;
                const hasAllergy = p.allergies.length > 0;
                return (
                  <div
                    key={p.patient_id}
                    className={cn(
                      "rounded-xl border p-2.5 text-xs transition-colors",
                      isLinked
                        ? "border-hospital-400 bg-hospital-50/40"
                        : "border-slate-200 bg-white hover:border-slate-300"
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => openDetail(p)}
                      className="w-full text-left"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <UserRound className="h-3.5 w-3.5 shrink-0 text-hospital-600" />
                          <span className="truncate font-semibold text-slate-900">
                            {p.name}
                          </span>
                          <span className="shrink-0 text-[11px] tabular-nums text-slate-500">
                            {p.gender} · {p.age}岁
                          </span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums text-slate-400">
                          {p.mrn}
                        </span>
                      </div>

                      <div className="mt-1.5 text-[11px] text-slate-600">
                        <span className="text-slate-400">病史：</span>
                        {p.medical_history.length > 0
                          ? p.medical_history.join("、")
                          : "暂无记录"}
                      </div>

                      <div className="mt-1 flex items-start gap-1 text-[11px]">
                        {hasAllergy ? (
                          <span className="inline-flex items-center gap-1 font-medium text-rose-700">
                            <AlertTriangle className="h-3 w-3 shrink-0 text-rose-600" />
                            过敏：{p.allergies.join("、")}
                          </span>
                        ) : (
                          <span className="text-slate-400">过敏史：无</span>
                        )}
                      </div>

                      <div className="mt-1.5 flex items-center justify-between text-[10px] tabular-nums text-slate-400">
                        <span>既往诊疗 {p.visits.length} 条</span>
                        <span>
                          {p.visits[0]
                            ? `${p.visits[0].visit_date} · ${p.visits[0].department}`
                            : "暂无门诊记录"}
                        </span>
                      </div>
                    </button>

                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-100 pt-2">
                      <button
                        type="button"
                        disabled={Boolean(exporting)}
                        onClick={() => void handleExport(p, "pdf")}
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium text-slate-600 hover:text-hospital-700 disabled:opacity-60"
                      >
                        <Download className="h-3 w-3" />
                        导出 PDF
                      </button>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => openDetail(p)}
                          className="shrink-0 whitespace-nowrap text-[11px] font-medium text-slate-600 hover:text-slate-900"
                        >
                          查看/录入
                        </button>
                        {onLinkToChat && (
                          <button
                            type="button"
                            onClick={() => onLinkToChat(p)}
                            className={cn(
                              "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                              isLinked
                                ? "bg-hospital-600 text-white"
                                : "border border-hospital-200 bg-hospital-50 text-hospital-700 hover:bg-hospital-100"
                            )}
                          >
                            <Send className="h-3 w-3" />
                            {isLinked ? "已带入" : "带入问诊"}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      {/* Create Mode */}
      {mode === "create" && (
        <form
          onSubmit={handleCreateSubmit}
          className="chat-scroll flex-1 space-y-2.5 overflow-y-auto p-3 text-xs"
        >
          <div className="grid grid-cols-2 gap-2">
            <label className="block text-[11px] font-medium text-slate-700">
              姓名 *
              <input
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="例如：周明"
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
              />
            </label>
            <label className="block text-[11px] font-medium text-slate-700">
              病历号（选填）
              <input
                value={newMrn}
                onChange={(e) => setNewMrn(e.target.value)}
                placeholder="留空自动生成"
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-hospital-400 focus:bg-white"
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="block text-[11px] font-medium text-slate-700">
              性别
              <select
                value={newGender}
                onChange={(e) =>
                  setNewGender(e.target.value as "男" | "女" | "未知")
                }
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
              >
                <option value="女">女</option>
                <option value="男">男</option>
                <option value="未知">未知</option>
              </select>
            </label>
            <label className="block text-[11px] font-medium text-slate-700">
              年龄
              <input
                type="number"
                min={0}
                max={130}
                value={newAge}
                onChange={(e) => setNewAge(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs tabular-nums outline-none focus:border-hospital-400 focus:bg-white"
              />
            </label>
          </div>

          <label className="block text-[11px] font-medium text-slate-700">
            既往病史（逗号/顿号分隔）
            <textarea
              rows={2}
              value={newHistory}
              onChange={(e) => setNewHistory(e.target.value)}
              placeholder="例如：高血压2级、2型糖尿病"
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
            />
          </label>

          <label className="block text-[11px] font-medium text-slate-700">
            药物/食物过敏史（逗号/顿号分隔）
            <textarea
              rows={2}
              value={newAllergies}
              onChange={(e) => setNewAllergies(e.target.value)}
              placeholder="例如：青霉素过敏、阿司匹林不耐受"
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
            />
          </label>

          <label className="block text-[11px] font-medium text-slate-700">
            临床备注（选填）
            <input
              value={newNotes}
              onChange={(e) => setNewNotes(e.target.value)}
              placeholder="如：长期抗凝管理中"
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
            />
          </label>

          <div className="space-y-2 border-t border-slate-100 pt-2.5">
            <div className="text-[11px] font-semibold text-slate-700">
              首条既往诊疗记录（选填）
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                value={initDept}
                onChange={(e) => setInitDept(e.target.value)}
                placeholder="就诊科室（如 心内科）"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
              />
              <input
                value={initDoctor}
                onChange={(e) => setInitDoctor(e.target.value)}
                placeholder="接诊医师"
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
              />
            </div>
            <input
              value={initComplaint}
              onChange={(e) => setInitComplaint(e.target.value)}
              placeholder="主诉（如 胸闷气短3天）"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
            />
            <input
              value={initDiagnosis}
              onChange={(e) => setInitDiagnosis(e.target.value)}
              placeholder="临床诊断"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
            />
            <input
              value={initPlan}
              onChange={(e) => setInitPlan(e.target.value)}
              placeholder="处置/用药方案"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
            />
          </div>

          <button
            type="submit"
            disabled={submitting || !newName.trim()}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-hospital-600 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-hospital-700 disabled:opacity-60"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            保存患者病历档案
          </button>
        </form>
      )}

      {/* Detail Mode */}
      {mode === "detail" && selectedPatient && (
        <div className="chat-scroll flex-1 space-y-3 overflow-y-auto p-3 text-xs">
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="text-sm font-semibold text-slate-900">
                  {selectedPatient.name}
                </div>
                <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                  {selectedPatient.gender} · {selectedPatient.age}岁 ·{" "}
                  <span className="font-mono">{selectedPatient.mrn}</span>
                </div>
              </div>
              {onLinkToChat && (
                <button
                  type="button"
                  onClick={() => onLinkToChat(selectedPatient)}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-hospital-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-hospital-700"
                >
                  <Send className="h-3 w-3" />
                  带入问诊
                </button>
              )}
            </div>

            {selectedPatient.notes && !editingProfile && (
              <p className="mt-2 border-t border-slate-200/80 pt-2 text-[11px] leading-relaxed text-slate-600">
                备注：{selectedPatient.notes}
              </p>
            )}

            {/* One-click EMR & Clinical Summary Export Actions */}
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-slate-200/80 pt-2.5">
              <button
                type="button"
                disabled={Boolean(exporting)}
                onClick={() => void handleExport(selectedPatient, "pdf")}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-hospital-200 bg-white px-2 py-1 text-[11px] font-medium text-hospital-700 transition-colors hover:bg-hospital-50 disabled:opacity-60"
              >
                {exporting === "pdf" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Download className="h-3 w-3" />
                )}
                导出病历 PDF
              </button>
              <button
                type="button"
                disabled={Boolean(exporting)}
                onClick={() => void handleExport(selectedPatient, "json")}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-60"
              >
                {exporting === "json" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <FileJson className="h-3 w-3" />
                )}
                结构化 JSON
              </button>
              <button
                type="button"
                disabled={Boolean(exporting)}
                onClick={() => void handleExport(selectedPatient, "md")}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-60"
              >
                {exporting === "md" ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <FileText className="h-3 w-3" />
                )}
                摘要 MD
              </button>
            </div>
          </div>

          {/* Medical History & Allergies */}
          <div className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-800">
                病史与过敏史
              </span>
              <button
                type="button"
                onClick={() => setEditingProfile((v) => !v)}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium text-hospital-700 hover:underline"
              >
                <Edit3 className="h-3 w-3" />
                {editingProfile ? "取消编辑" : "编辑"}
              </button>
            </div>

            {editingProfile ? (
              <form onSubmit={handleUpdateProfile} className="mt-2.5 space-y-2">
                <label className="block text-[11px] text-slate-600">
                  既往病史（顿号/逗号分隔）
                  <textarea
                    rows={2}
                    value={editHistory}
                    onChange={(e) => setEditHistory(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
                  />
                </label>
                <label className="block text-[11px] text-slate-600">
                  过敏史（顿号/逗号分隔）
                  <textarea
                    rows={2}
                    value={editAllergies}
                    onChange={(e) => setEditAllergies(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
                  />
                </label>
                <label className="block text-[11px] text-slate-600">
                  备注
                  <input
                    value={editNotes}
                    onChange={(e) => setEditNotes(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-xs outline-none focus:border-hospital-400 focus:bg-white"
                  />
                </label>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex w-full items-center justify-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-60"
                >
                  {submitting && <Loader2 className="h-3 w-3 animate-spin" />}
                  保存修订
                </button>
              </form>
            ) : (
              <div className="mt-2 space-y-2 text-[11px]">
                <div>
                  <span className="font-medium text-slate-500">既往病史：</span>
                  <span className="text-slate-800">
                    {selectedPatient.medical_history.length > 0
                      ? selectedPatient.medical_history.join(" / ")
                      : "暂无记录"}
                  </span>
                </div>
                <div>
                  <span className="font-medium text-slate-500">过敏史：</span>
                  {selectedPatient.allergies.length > 0 ? (
                    <span className="font-medium text-rose-700">
                      {selectedPatient.allergies.join(" / ")}
                    </span>
                  ) : (
                    <span className="text-slate-500">无明确药物/食物过敏</span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Past Visits Timeline + Quick Add */}
          <div className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-800">
                既往诊疗记录 ({selectedPatient.visits.length})
              </span>
              <button
                type="button"
                onClick={() => setAddingVisit((v) => !v)}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-hospital-200 bg-hospital-50 px-2 py-0.5 text-[11px] font-medium text-hospital-700 hover:bg-hospital-100"
              >
                <Plus className="h-3 w-3" />
                {addingVisit ? "收起" : "录入诊疗"}
              </button>
            </div>

            {addingVisit && (
              <form
                onSubmit={handleAddVisit}
                className="mt-2.5 space-y-2 border-b border-slate-100 pb-3"
              >
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    type="date"
                    value={visitDate}
                    onChange={(e) => setVisitDate(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] tabular-nums outline-none focus:border-hospital-400 focus:bg-white"
                  />
                  <input
                    required
                    value={visitDept}
                    onChange={(e) => setVisitDept(e.target.value)}
                    placeholder="就诊科室 *"
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] outline-none focus:border-hospital-400 focus:bg-white"
                  />
                </div>
                <input
                  value={visitDoctor}
                  onChange={(e) => setVisitDoctor(e.target.value)}
                  placeholder="接诊医师（如 李明）"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] outline-none focus:border-hospital-400 focus:bg-white"
                />
                <input
                  required
                  value={visitComplaint}
                  onChange={(e) => setVisitComplaint(e.target.value)}
                  placeholder="主诉症状 *"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] outline-none focus:border-hospital-400 focus:bg-white"
                />
                <input
                  required
                  value={visitDiagnosis}
                  onChange={(e) => setVisitDiagnosis(e.target.value)}
                  placeholder="临床诊断 *"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] outline-none focus:border-hospital-400 focus:bg-white"
                />
                <textarea
                  rows={2}
                  value={visitPlan}
                  onChange={(e) => setVisitPlan(e.target.value)}
                  placeholder="诊疗方案与用药建议"
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] outline-none focus:border-hospital-400 focus:bg-white"
                />
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex w-full items-center justify-center gap-1 rounded-lg bg-hospital-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-hospital-700 disabled:opacity-60"
                >
                  {submitting && <Loader2 className="h-3 w-3 animate-spin" />}
                  确认录入本次诊疗
                </button>
              </form>
            )}

            <div className="mt-2.5 space-y-2.5">
              {selectedPatient.visits.length === 0 ? (
                <div className="py-4 text-center text-[11px] text-slate-400">
                  暂无既往诊疗记录
                </div>
              ) : (
                selectedPatient.visits.map((v) => (
                  <div
                    key={v.visit_id}
                    className="border-b border-slate-100 pb-2.5 last:border-b-0 last:pb-0"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                      <span className="inline-flex items-center gap-1 font-medium text-hospital-700">
                        <CalendarDays className="h-3 w-3 text-slate-400" />
                        {v.visit_date} · {v.department}
                      </span>
                      <span className="text-slate-500">{v.doctor_name}</span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-800">
                      <span className="font-medium">诊断：</span>
                      {v.diagnosis}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-600">
                      <span className="text-slate-400">主诉：</span>
                      {v.chief_complaint}
                    </div>
                    {v.treatment_plan && (
                      <div className="mt-0.5 text-[11px] leading-relaxed text-slate-600">
                        <span className="text-slate-400">处置：</span>
                        {v.treatment_plan}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
