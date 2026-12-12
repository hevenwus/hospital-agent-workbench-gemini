"use client";

import { useState } from "react";
import { Loader2, RefreshCw, ShieldCheck, ShieldX } from "lucide-react";
import { postHitl } from "@/lib/api";

export function HitlPanel({
  token,
  onDone,
}: {
  token: string;
  onDone: (
    status: "approved" | "rejected" | "modified" | "expired",
    reply?: string,
    agentPath?: string[]
  ) => void;
}) {
  const [doctorId, setDoctorId] = useState("DR-001");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (action: "approve" | "reject" | "modify") => {
    setLoading(true);
    setError(null);
    try {
      const res = await postHitl({
        hitl_token: token,
        approved: action === "approve",
        action,
        doctor_id: doctorId.trim() || "DR-001",
        note: note.trim() || null,
      });
      onDone(res.status, res.reply || undefined, res.agent_path);
    } catch (e) {
      setError(e instanceof Error ? e.message : "审批失败");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mt-3 rounded-xl border border-orange-200 bg-orange-50/80 p-3">
      <div className="mb-2 text-xs font-semibold text-orange-900">
        Human-in-the-Loop · 医生审批（支持批准 / 修订重生成 / 驳回）
      </div>
      <div className="mb-2 grid gap-2 sm:grid-cols-2">
        <label className="block text-[11px] text-slate-600">
          医生工号
          <input
            className="mt-1 w-full rounded-lg border border-orange-200 bg-white px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-orange-300"
            value={doctorId}
            onChange={(e) => setDoctorId(e.target.value)}
            disabled={loading}
          />
        </label>
        <label className="block text-[11px] text-slate-600">
          审批备注 / 修改指导
          <input
            className="mt-1 w-full rounded-lg border border-orange-200 bg-white px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-orange-300"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={loading}
            placeholder="例如：补充提醒先查肝肾功能"
          />
        </label>
      </div>
      {error && <p className="mb-2 text-xs text-rose-600">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={loading}
          onClick={() => decide("approve")}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <ShieldCheck className="h-3.5 w-3.5" />
          )}
          批准
        </button>
        <button
          type="button"
          disabled={loading}
          onClick={() => decide("modify")}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-60"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
          修改重生成
        </button>
        <button
          type="button"
          disabled={loading}
          onClick={() => decide("reject")}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-white px-3 py-2 text-xs font-medium text-rose-700 ring-1 ring-rose-200 hover:bg-rose-50 disabled:opacity-60"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <ShieldX className="h-3.5 w-3.5" />
          )}
          驳回
        </button>
      </div>
    </div>
  );
}
