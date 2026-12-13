"use client";

import Link from "next/link";
import { useState } from "react";
import {
  ArrowRight,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
} from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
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
  const { role, userId, token: authToken } = useAuth();
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isDoctor = role === "doctor" && Boolean(authToken);

  const decide = async (action: "approve" | "reject" | "modify") => {
    if (!authToken) return;
    setLoading(true);
    setError(null);
    try {
      const res = await postHitl(
        {
          hitl_token: token,
          approved: action === "approve",
          action,
          doctor_id: userId || "DR-001",
          note: note.trim() || null,
        },
        authToken
      );
      onDone(res.status, res.reply || undefined, res.agent_path);
    } catch (e) {
      setError(e instanceof Error ? e.message : "审批失败");
    } finally {
      setLoading(false);
    }
  };

  if (!isDoctor) {
    return (
      <div className="mt-3 rounded-xl border border-orange-200 bg-orange-50/80 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-orange-900">
            <ShieldAlert className="h-4 w-4 text-orange-600" />
            <span>Human-in-the-Loop · 已提交至医生审方队列</span>
          </div>
          <span className="rounded bg-orange-100 px-1.5 py-0.5 font-mono text-[10px] text-orange-800">
            {token}
          </span>
        </div>
        <p className="mt-1.5 text-xs text-slate-600">
          该高风险建议已按医疗安全规范与患者端权限隔离，需执业医师在独立审方台核验工具证据并签名确认后生效。
        </p>
        <div className="mt-2.5 flex items-center justify-end">
          <Link
            href="/doctor"
            className="inline-flex items-center gap-1.5 rounded-lg bg-orange-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-orange-700"
          >
            前往医生审方台处理
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-3 rounded-xl border border-orange-200 bg-orange-50/80 p-3">
      <div className="mb-2 flex items-center justify-between text-xs font-semibold text-orange-900">
        <span>
          Human-in-the-Loop · 执业医师审批（当前工号：{userId || "doctor"}）
        </span>
        <Link
          href="/doctor"
          className="text-[11px] font-medium text-hospital-700 hover:underline"
        >
          进入独立审方台 →
        </Link>
      </div>
      <label className="mb-2 block text-[11px] text-slate-600">
        审批备注 / 修改指导
        <input
          className="mt-1 w-full rounded-lg border border-orange-200 bg-white px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-orange-300"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          disabled={loading}
          placeholder="例如：补充提醒先查肝肾功能"
        />
      </label>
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
