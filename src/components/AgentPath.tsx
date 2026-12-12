import { agentLabel, cn } from "@/lib/utils";

export function AgentPath({ path }: { path?: string[] }) {
  if (!path?.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {path.map((name, i) => (
        <span key={`${name}-${i}`} className="inline-flex items-center gap-1">
          {i > 0 && <span className="text-slate-300 text-xs">→</span>}
          <span
            className={cn(
              "rounded-md bg-hospital-50 px-1.5 py-0.5 text-[11px] font-medium text-hospital-800 ring-1 ring-hospital-100"
            )}
          >
            {agentLabel(name)}
          </span>
        </span>
      ))}
    </div>
  );
}
