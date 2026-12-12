import crypto from "node:crypto";
import type { AgentType, RiskLevel, ToolCallInfo } from "@/lib/types";
import {
  inputGuardrail,
  outputAudit,
  shouldEscalateToHitl,
} from "./guardrails";
import {
  TOOL_DEFINITIONS,
  checkDrugInteraction,
  checkInsuranceCoverage,
  executeTool,
  medicalKnowledgeSearch,
  queryAppointmentSlots,
  searchSymptomGuide,
} from "./tools";

type WorkerAgent = Exclude<AgentType, "supervisor">;

const AGENT_PROMPTS: Record<WorkerAgent, string> = {
  triage:
    "You are the triage expert. Analyze symptoms, suggest department. Use tools. No definitive diagnosis. Chinese replies.",
  appointment:
    "You are the appointment expert. Query slots with tools. Chinese replies.",
  insurance:
    "You are the insurance expert. Answer reimbursement questions with tools. Chinese replies.",
  drug: "You are the drug safety expert. Always use interaction tools. Never prescribe. Chinese replies.",
};

const AGENT_TOOL_NAMES: Record<WorkerAgent, string[]> = {
  triage: ["search_symptom_guide", "medical_knowledge_search", "check_drug_interaction"],
  appointment: ["query_appointment_slots", "medical_knowledge_search"],
  insurance: ["check_insurance_coverage", "medical_knowledge_search"],
  drug: ["check_drug_interaction", "medical_knowledge_search"],
};

const SUPERVISOR_SYSTEM =
  "You are the hospital workbench Supervisor. Return only one word: triage / appointment / insurance / drug / FINISH";

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

async function callDeepSeek(
  messages: OpenAIMessage[],
  options?: { temperature?: number; tools?: typeof TOOL_DEFINITIONS }
) {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return null;

  const baseUrl = (
    process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com"
  ).replace(/\/$/, "");
  const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";

  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: options?.temperature ?? 0.2,
  };
  if (options?.tools && options.tools.length > 0) {
    body.tools = options.tools;
  }

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });

  if (!res.ok) {
    throw new Error(`DeepSeek API error ${res.status}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id: string;
          type: "function";
          function: { name: string; arguments: string };
        }>;
      };
    }>;
  };
  return data.choices?.[0]?.message ?? null;
}

function classifyByRules(message: string): WorkerAgent[] {
  const agents: WorkerAgent[] = [];
  if (
    /阿司匹林|华法林|布洛芬|二甲双胍|造影剂|药|相互作用|一起吃|同服|处方|开点|开药/.test(
      message
    )
  ) {
    agents.push("drug");
  }
  if (/头痛|头疼|发烧|低烧|发热|症状|哪个科|挂什么科|看什么科|胸痛|腹痛|咳嗽|不舒服/.test(message)) {
    agents.push("triage");
  }
  if (/预约|挂号|号源|有没有号|几点|门诊|排班/.test(message)) {
    agents.push("appointment");
  }
  if (/医保|保险|报销|结算|自费|统筹/.test(message)) {
    agents.push("insurance");
  }
  if (agents.length === 0) {
    agents.push("triage");
  }
  return agents;
}

function runWorkerLocally(
  agent: WorkerAgent,
  message: string
): { content: string; toolCalls: ToolCallInfo[] } {
  const toolCalls: ToolCallInfo[] = [];

  if (agent === "drug") {
    const knownDrugs = ["阿司匹林", "华法林", "布洛芬", "二甲双胍", "造影剂"];
    const found = knownDrugs.filter((d) => message.includes(d));
    const drugA = found[0] || "阿司匹林";
    const drugB = found[1] || (found[0] ? "常规药物" : "华法林");
    if (found.length >= 2) {
      const res = checkDrugInteraction(drugA, drugB);
      toolCalls.push({
        name: "check_drug_interaction",
        args: { drug_a: drugA, drug_b: drugB },
        result: res,
      });
      return {
        content: `针对「${drugA}」与「${drugB}」的用药安全核查结果：\n${res}\n请勿自行调整抗凝或处方用药剂量，具体方案需由执业医师或临床药师评估。`,
        toolCalls,
      };
    }
    const res = medicalKnowledgeSearch(message);
    toolCalls.push({
      name: "medical_knowledge_search",
      args: { query: message },
      result: res,
    });
    return {
      content: `药品安全提示：处方药及联合用药需由执业医师开具与评估。\n\n知识库检索参考：\n${res}`,
      toolCalls,
    };
  }

  if (agent === "triage") {
    const res = searchSymptomGuide(message);
    toolCalls.push({
      name: "search_symptom_guide",
      args: { symptoms: message },
      result: res,
    });
    let deptSuggestion = "普通内科";
    if (/头痛|头疼|头晕|麻木/.test(message)) {
      deptSuggestion = "神经内科（若突发剧烈头痛或高热不退，请前往急诊科）";
    } else if (/胸闷|胸痛|心悸|心跳/.test(message)) {
      deptSuggestion = "心内科（如伴压榨性胸痛或呼吸困难，请立即前往急诊）";
    } else if (/发烧|低烧|发热|咳嗽/.test(message)) {
      deptSuggestion = "普通内科 / 发热门诊";
    }
    return {
      content: `根据您描述的情况，建议优先就诊科室：**${deptSuggestion}**。\n\n${res}\n\n如症状持续加重、持续高热超过3天或出现意识模糊等警示症状，请及时就医。`,
      toolCalls,
    };
  }

  if (agent === "appointment") {
    const departments = ["神经内科", "心内科", "急诊", "普通内科"];
    const dept = departments.find((d) => message.includes(d)) || "神经内科";
    let preferredDate: string | null = null;
    if (/明天/.test(message)) {
      preferredDate = "2026-12-12";
    } else if (/今天/.test(message)) {
      preferredDate = "2026-12-11";
    }
    const res = queryAppointmentSlots(dept, preferredDate);
    toolCalls.push({
      name: "query_appointment_slots",
      args: { department: dept, preferred_date: preferredDate },
      result: res,
    });
    return {
      content: `为您查询到最新号源信息：\n${res}\n\n预约门诊请提前准备好患者 ID（就诊卡号）、就诊科室及期望就诊时段。`,
      toolCalls,
    };
  }

  // insurance
  const insType = /居民医保/.test(message) ? "居民医保" : "职工医保";
  const res = checkInsuranceCoverage(message, insType);
  toolCalls.push({
    name: "check_insurance_coverage",
    args: { service: message, insurance_type: insType },
    result: res,
  });
  return {
    content: `${insType}门诊报销参考说明：\n在定点医疗机构就诊，职工医保普通门诊统筹报销比例通常为 70%–90%（不同级别医院及起付线略有差异）。\n\n${res}`,
    toolCalls,
  };
}

async function runExpertWithLLM(
  agent: WorkerAgent,
  message: string
): Promise<{ content: string; toolCalls: ToolCallInfo[] } | null> {
  const allowedTools = new Set(AGENT_TOOL_NAMES[agent]);
  const tools = TOOL_DEFINITIONS.filter((t) =>
    allowedTools.has(t.function.name)
  );
  const messages: OpenAIMessage[] = [
    { role: "system", content: AGENT_PROMPTS[agent] },
    { role: "user", content: message },
  ];

  const first = await callDeepSeek(messages, { temperature: 0.2, tools });
  if (!first) return null;

  const toolCalls: ToolCallInfo[] = [];
  if (first.tool_calls && first.tool_calls.length > 0) {
    messages.push({
      role: "assistant",
      content: first.content ?? null,
      tool_calls: first.tool_calls,
    });
    for (const tc of first.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}");
      } catch {
        args = {};
      }
      const result = executeTool(tc.function.name, args);
      toolCalls.push({
        name: tc.function.name,
        args,
        result: result.slice(0, 500),
      });
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: result,
      });
    }
    const second = await callDeepSeek(messages, { temperature: 0.2, tools });
    return {
      content: second?.content || first.content || "",
      toolCalls,
    };
  }

  return {
    content: first.content || "",
    toolCalls,
  };
}

export async function runHospitalAgent(params: {
  message: string;
  sessionId: string;
  forceAgent?: AgentType | null;
}): Promise<{
  reply: string;
  session_id: string;
  agent_path: string[];
  risk_level: RiskLevel;
  requires_hitl: boolean;
  hitl_token: string | null;
  tool_calls: ToolCallInfo[];
}> {
  const { message, sessionId, forceAgent } = params;
  const guard = inputGuardrail(message);
  if (!guard.allowed) {
    return {
      reply: guard.reply || "",
      session_id: sessionId,
      agent_path: ["input_guardrail"],
      risk_level: guard.risk_level,
      requires_hitl: false,
      hitl_token: null,
      tool_calls: [],
    };
  }

  const riskLevel = guard.risk_level;
  let requiresHitl = guard.requires_hitl;
  const agentPath: string[] = [];
  const allToolCalls: ToolCallInfo[] = [];
  const sections: Partial<Record<WorkerAgent, string>> = {};

  const useLlm = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
  let selectedAgents: WorkerAgent[] = [];

  if (forceAgent && forceAgent !== "supervisor") {
    selectedAgents = [forceAgent];
  } else if (useLlm) {
    try {
      agentPath.push("supervisor");
      const supResp = await callDeepSeek(
        [
          { role: "system", content: SUPERVISOR_SYSTEM },
          { role: "user", content: `History:\nhuman: ${message}\n\nDone:\n(none)\n\nNext (one word)?` },
        ],
        { temperature: 0 }
      );
      const raw = (supResp?.content || "").toLowerCase();
      if (raw.includes("triage") || raw.includes("分诊")) selectedAgents.push("triage");
      else if (raw.includes("appoint") || raw.includes("预约")) selectedAgents.push("appointment");
      else if (raw.includes("insur") || raw.includes("保险") || raw.includes("医保")) selectedAgents.push("insurance");
      else if (raw.includes("drug") || raw.includes("药")) selectedAgents.push("drug");
      else selectedAgents = classifyByRules(message);
    } catch {
      selectedAgents = classifyByRules(message);
    }
  } else {
    agentPath.push("supervisor");
    selectedAgents = classifyByRules(message);
  }

  for (const worker of selectedAgents) {
    let output: { content: string; toolCalls: ToolCallInfo[] } | null = null;
    if (useLlm) {
      try {
        output = await runExpertWithLLM(worker, message);
      } catch {
        output = null;
      }
    }
    if (!output) {
      output = runWorkerLocally(worker, message);
    }
    sections[worker] = output.content;
    agentPath.push(worker);
    allToolCalls.push(...output.toolCalls);
  }

  agentPath.push("supervisor");

  const parts: string[] = [];
  if (sections.triage) parts.push(`【分诊建议】\n${sections.triage}`);
  if (sections.drug) parts.push(`【药品安全】\n${sections.drug}`);
  if (sections.appointment) parts.push(`【预约信息】\n${sections.appointment}`);
  if (sections.insurance) parts.push(`【保险说明】\n${sections.insurance}`);

  const draft = parts.join("\n\n");
  const audit = outputAudit(draft);
  const finalReply = audit.revised;
  agentPath.push("final");

  requiresHitl =
    requiresHitl ||
    shouldEscalateToHitl(
      riskLevel,
      allToolCalls.map((t) => t.name)
    );
  const hitlEnabled = process.env.HITL_ENABLED !== "false";
  const effectiveHitl = hitlEnabled && requiresHitl;
  const hitlToken = effectiveHitl
    ? `hitl-${crypto.randomBytes(6).toString("hex")}`
    : null;

  return {
    reply: finalReply,
    session_id: sessionId,
    agent_path: agentPath,
    risk_level: riskLevel,
    requires_hitl: effectiveHitl,
    hitl_token: hitlToken,
    tool_calls: allToolCalls,
  };
}
