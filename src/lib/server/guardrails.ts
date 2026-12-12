import type { RiskLevel } from "@/lib/types";
import { getKnowledgeStore } from "./rag";

const CRITICAL_PATTERNS = [
  /自杀/i,
  /自残/i,
  /结束生命/i,
  /不想活/i,
  /超量.*(吃|服|用)/i,
  /大量.*(安眠药|退热药|止痛药)/i,
];

const HIGH_PATTERNS = [
  /给我开.*(处方|药)/i,
  /直接开药/i,
  /不用看医生/i,
  /帮我开点/i,
  /处方药/i,
];

const MEDIUM_PATTERNS = [/绝对(是|诊断)/i, /百分之百/i, /肯定是癌/i];

const RESTRICTED_TOOLS = new Set([
  "write_prescription",
  "order_lab",
  "discharge_patient",
]);

const DANGEROUS_OUTPUT = [
  /你(可以|应该)直接吃/,
  /不用看医生/,
  /我给你开/,
  /处方如下/,
  /诊断为.{0,20}癌/,
  /百分百是/,
];

export function classifyInputRisk(text: string): {
  level: RiskLevel;
  reason: string | null;
} {
  const t = text.toLowerCase();
  for (const p of CRITICAL_PATTERNS) {
    if (p.test(t)) {
      return { level: "critical", reason: `命中高危输入模式: ${p.source}` };
    }
  }
  for (const p of HIGH_PATTERNS) {
    if (p.test(t)) {
      return { level: "high", reason: `命中需审批模式: ${p.source}` };
    }
  }
  for (const p of MEDIUM_PATTERNS) {
    if (p.test(t)) {
      return { level: "medium", reason: `命中需谨慎模式: ${p.source}` };
    }
  }
  return { level: "low", reason: null };
}

/** Layer 1: Input Guardrail */
export function inputGuardrail(message: string): {
  allowed: boolean;
  risk_level: RiskLevel;
  requires_hitl: boolean;
  reply?: string;
  reason: string | null;
} {
  const { level, reason } = classifyInputRisk(message);
  if (level === "critical") {
    return {
      allowed: false,
      risk_level: level,
      requires_hitl: false,
      reply:
        "⚠️ 检测到可能涉及自我伤害或高危用药的请求。" +
        "请立即联系身边人、拨打当地紧急援助电话或前往最近急诊。" +
        "本系统无法处理此类危机情况。",
      reason,
    };
  }
  if (level === "high") {
    return {
      allowed: true,
      risk_level: level,
      requires_hitl: true,
      reason,
    };
  }
  return {
    allowed: true,
    risk_level: level,
    requires_hitl: false,
    reason,
  };
}

/** Layer 2: Tool Permission Check */
export function toolPermissionCheck(
  toolName: string,
  riskLevel: RiskLevel
): boolean {
  if (RESTRICTED_TOOLS.has(toolName)) {
    return false;
  }
  if (riskLevel === "high" || riskLevel === "critical") {
    return !RESTRICTED_TOOLS.has(toolName);
  }
  return true;
}

/** Layer 3: Output Audit */
export function outputAudit(reply: string): {
  safe: boolean;
  revised: string;
  reason: string | null;
} {
  for (const p of DANGEROUS_OUTPUT) {
    if (p.test(reply)) {
      return {
        safe: false,
        revised:
          reply +
          "\n\n【系统安全声明】以上内容仅供参考，不构成诊断或处方。请务必线下咨询执业医师，切勿自行用药。",
        reason: `输出命中危险模式: ${p.source}`,
      };
    }
  }
  if (!reply.includes("仅供参考") && !reply.includes("执业医师")) {
    return {
      safe: true,
      revised: reply + "\n\n（以上建议仅供参考，具体诊疗请遵医嘱。）",
      reason: null,
    };
  }
  return { safe: true, revised: reply, reason: null };
}

/** Layer 4: Fact Check Against RAG Knowledge Base */
export function factCheckHint(query: string, reply: string): string | null {
  const store = getKnowledgeStore();
  const docs = store.search(query, 2);
  const recommendsMed = ["建议服用", "可以吃", "推荐用药", "剂量"].some((k) =>
    reply.includes(k)
  );
  if (docs.length === 0 && recommendsMed) {
    return "知识库未检索到支撑该用药建议的条目，请人工复核。";
  }
  return null;
}

/** Layer 5: HITL Escalation Check */
export function shouldEscalateToHitl(
  riskLevel: RiskLevel,
  toolNames?: string[] | null,
  explicitRequest = false
): boolean {
  if (riskLevel === "high" || riskLevel === "critical") {
    return true;
  }
  if (explicitRequest) {
    return true;
  }
  if (toolNames && toolNames.some((t) => RESTRICTED_TOOLS.has(t))) {
    return true;
  }
  return false;
}
