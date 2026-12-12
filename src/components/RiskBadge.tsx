import type { RiskLevel } from "@/lib/types";
import { cn } from "@/lib/utils";

const MAP: Record<RiskLevel, { label: string; className: string }> = {
  low: { label: "低风险", className: "bg-emerald-50 text-emerald-700 ring-emerald-200" },
  medium: { label: "中风险", className: "bg-amber-50 text-amber-800 ring-amber-200" },
  high: { label: "高风险 · 需审批", className: "bg-orange-50 text-orange-800 ring-orange-200" },
  critical: { label: "危急 · 已拦截", className: "bg-rose-50 text-rose-800 ring-rose-200" },
};

export function RiskBadge({ level }: { level?: RiskLevel }) {
  if (!level) return null;
  const item = MAP[level];
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset",
        item.className
      )}
    >
      {item.label}
    </span>
  );
}
