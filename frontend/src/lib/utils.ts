import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function uid(prefix = "id") {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export function formatTime(ts: number) {
  // Deterministic HH:mm. Avoids toLocaleTimeString(), whose output depends on
  // Node ICU data / server timezone and can differ between SSR and the browser.
  if (!Number.isFinite(ts)) return "--:--";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "--:--";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

const AGENT_LABEL: Record<string, string> = {
  supervisor: "调度",
  triage: "分诊",
  appointment: "预约",
  insurance: "保险",
  drug: "药品",
  final: "汇总",
  input_guardrail: "安全拦截",
  hitl_modify: "医生修订",
};

export function agentLabel(name: string) {
  return AGENT_LABEL[name] || name;
}
