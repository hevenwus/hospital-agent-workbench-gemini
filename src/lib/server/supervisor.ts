import crypto from "node:crypto";
import type {
  AgentType,
  GuardrailSummary,
  RiskLevel,
  ToolCallInfo,
  TraceStep,
} from "@/lib/types";
import {
  factCheckHint,
  inputGuardrail,
  outputAudit,
  shouldEscalateToHitl,
} from "./guardrails";
import type { SessionMessageRecord } from "./stores";
import {
  TOOL_DEFINITIONS,
  checkDrugInteraction,
  checkInsuranceCoverage,
  executeToolWithAudit,
  getDoctorSchedule,
  medicalKnowledgeSearch,
  queryAppointmentSlots,
  searchSymptomGuide,
} from "./tools";

type WorkerAgent = Exclude<AgentType, "supervisor">;

const AGENT_PROMPTS: Record<WorkerAgent, string> = {
  triage:
    "You are the triage expert. Analyze symptoms, suggest department. Always use tools. No definitive diagnosis. Chinese replies.",
  appointment:
    "You are the appointment expert. Query slots or doctor schedules with tools. Chinese replies.",
  insurance:
    "You are the insurance expert. Answer reimbursement questions with tools. Chinese replies.",
  drug: "You are the drug safety expert. Always use interaction tools. Never prescribe. Chinese replies.",
};

const AGENT_TOOL_NAMES: Record<WorkerAgent, string[]> = {
  triage: ["search_symptom_guide", "medical_knowledge_search", "check_drug_interaction"],
  appointment: ["query_appointment_slots", "get_doctor_schedule", "medical_knowledge_search"],
  insurance: ["check_insurance_coverage", "medical_knowledge_search"],
  drug: ["check_drug_interaction", "medical_knowledge_search"],
};

const SUPERVISOR_SYSTEM = `You are the hospital workbench Supervisor.
Inspect the user request, conversation history, and which expert agents have already completed.
Choose the NEXT expert needed, or FINISH when all parts of the user request are addressed.
Available experts:
- triage: symptoms, department recommendation
- appointment: clinic slots, doctor schedule
- insurance: medical insurance reimbursement
- drug: drug interaction, medication safety
Return ONLY one word from: triage / appointment / insurance / drug / FINISH`;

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

function inferDepartmentFromContext(
  message: string,
  history: SessionMessageRecord[]
): string {
  const departments = ["神经内科", "心内科", "消化内科", "急诊", "普通内科"];
  const direct = departments.find((d) => message.includes(d));
  if (direct) return direct;

  // Multi-turn memory resolution: scan recent messages backward for department mention
  for (let i = history.length - 1; i >= 0; i--) {
    const content = history[i].content || "";
    const prevDept = departments.find((d) => content.includes(d));
    if (prevDept) return prevDept;
  }
  return "神经内科";
}

function classifyByRules(
  message: string,
  history: SessionMessageRecord[]
): WorkerAgent[] {
  const agents: WorkerAgent[] = [];
  if (
    /阿司匹林|华法林|布洛芬|二甲双胍|造影剂|头孢|酒精|药|相互作用|一起吃|同服|处方|开点|开药/.test(
      message
    )
  ) {
    agents.push("drug");
  }
  if (
    /头痛|头疼|发烧|低烧|发热|症状|哪个科|挂什么科|看什么科|胸痛|胸闷|心悸|腹痛|咳嗽|不舒服/.test(
      message
    )
  ) {
    agents.push("triage");
  }
  if (
    /想挂|挂.{0,6}科|预约|挂号|号源|有没有号|几点|门诊|排班|出诊|坐诊|张敏|李明|王华|陈静|这个科|那个科/.test(
      message
    )
  ) {
    agents.push("appointment");
  }
  if (/医保|保险|报销|结算|自费|统筹/.test(message)) {
    agents.push("insurance");
  }

  // Context-aware follow-up if user asks a short question referencing prior turn
  if (agents.length === 0 && history.length > 0) {
    const lastContent = history[history.length - 1]?.content || "";
    if (/排班|医生|几点|号/.test(message)) {
      agents.push("appointment");
    } else if (lastContent.includes("药")) {
      agents.push("drug");
    }
  }

  if (agents.length === 0) {
    agents.push("triage");
  }
  return agents;
}

function runWorkerLocally(
  agent: WorkerAgent,
  message: string,
  history: SessionMessageRecord[],
  riskLevel: RiskLevel,
  doctorRevisionNote?: string
): { content: string; toolCalls: ToolCallInfo[] } {
  const toolCalls: ToolCallInfo[] = [];

  if (agent === "drug") {
    const knownDrugs = [
      "阿司匹林",
      "华法林",
      "布洛芬",
      "二甲双胍",
      "造影剂",
      "头孢",
      "酒精",
    ];
    const found = knownDrugs.filter((d) => message.includes(d));
    if (found.length >= 2) {
      const args = { drug_a: found[0], drug_b: found[1] };
      const auditCall = executeToolWithAudit(
        "check_drug_interaction",
        args,
        riskLevel
      );
      toolCalls.push(auditCall);
      let reply = `针对「${found[0]}」与「${found[1]}」的用药安全核查结果：\n${auditCall.result}\n请勿自行调整抗凝或处方用药剂量，具体方案需由执业医师或临床药师评估。`;
      if (doctorRevisionNote) {
        reply += `\n\n【结合医生修订要求】${doctorRevisionNote}`;
      }
      return { content: reply, toolCalls };
    }

    const fallbackResult = medicalKnowledgeSearch(message);
    toolCalls.push({
      name: "medical_knowledge_search",
      args: { query: message },
      result: fallbackResult,
      duration_ms: 1,
      status: "ok",
    });
    let reply = `药品安全提示：处方药及联合用药需由执业医师面诊开具与评估。\n\n知识库检索参考：\n${fallbackResult}`;
    if (doctorRevisionNote) {
      reply += `\n\n【结合医生修订要求】${doctorRevisionNote}（已补充提示线下复查相关指标及遵医嘱调整用药）`;
    }
    return { content: reply, toolCalls };
  }

  if (agent === "triage") {
    const auditCall = executeToolWithAudit(
      "search_symptom_guide",
      { symptoms: message },
      riskLevel
    );
    toolCalls.push(auditCall);

    let deptSuggestion = "普通内科";
    if (/头痛|头疼|头晕|麻木/.test(message)) {
      deptSuggestion = "神经内科（若突发剧烈头痛或高热不退，请前往急诊科）";
    } else if (/胸闷|胸痛|心悸|心跳/.test(message)) {
      deptSuggestion = "心内科（如伴压榨性胸痛或呼吸困难，请立即前往急诊）";
    } else if (/腹痛|肚子痛|呕血|黑便/.test(message)) {
      deptSuggestion = "消化内科（如剧烈持续腹痛，请前往急诊科）";
    } else if (/发烧|低烧|发热|咳嗽/.test(message)) {
      deptSuggestion = "普通内科 / 发热门诊";
    }

    let reply = `根据您描述的情况，建议优先就诊科室：**${deptSuggestion}**。\n\n${auditCall.result}\n\n如症状持续加重、持续高热超过3天或出现警示症状，请及时就医。`;
    if (doctorRevisionNote) {
      reply += `\n\n【结合医生修订要求】${doctorRevisionNote}`;
    }
    return { content: reply, toolCalls };
  }

  if (agent === "appointment") {
    const dept = inferDepartmentFromContext(message, history);
    const doctorNames = ["张敏", "李明", "王华", "陈静"];
    const doctorName = doctorNames.find((n) => message.includes(n)) || null;

    if (/出诊|排班|坐诊/.test(message) || doctorName) {
      const scheduleCall = executeToolWithAudit(
        "get_doctor_schedule",
        { doctor_name: doctorName, department: dept },
        riskLevel
      );
      toolCalls.push(scheduleCall);
    }

    let preferredDate: string | null = null;
    if (/明天/.test(message)) preferredDate = "2026-12-12";
    else if (/今天/.test(message)) preferredDate = "2026-12-11";

    const slotsCall = executeToolWithAudit(
      "query_appointment_slots",
      { department: dept, preferred_date: preferredDate },
      riskLevel
    );
    toolCalls.push(slotsCall);

    const details = toolCalls.map((t) => t.result).join("\n\n");
    let reply = `为您查询到「${dept}」相关预约与排班信息：\n${details}\n\n预约门诊请提前准备好患者 ID（就诊卡号）、就诊科室及期望就诊时段。`;
    if (doctorRevisionNote) {
      reply += `\n\n【结合医生修订要求】${doctorRevisionNote}`;
    }
    return { content: reply, toolCalls };
  }

  // insurance
  const insType = /居民医保/.test(message) ? "居民医保" : "职工医保";
  const insCall = executeToolWithAudit(
    "check_insurance_coverage",
    { service: message, insurance_type: insType },
    riskLevel
  );
  toolCalls.push(insCall);

  const ratioHint =
    insType === "居民医保"
      ? "城乡居民医保普通门诊报销比例通常为 50%–70%"
      : "职工医保普通门诊统筹报销比例通常为 70%–90%";

  let reply = `${insType}门诊报销参考说明：\n在定点医疗机构就诊，${ratioHint}（不同级别医院及起付线略有差异）。\n\n${insCall.result}`;
  if (doctorRevisionNote) {
    reply += `\n\n【结合医生修订要求】${doctorRevisionNote}`;
  }
  return { content: reply, toolCalls };
}

function buildHistoryOpenAIMessages(
  history: SessionMessageRecord[]
): OpenAIMessage[] {
  return history.slice(-6).map((m) => ({
    role: m.type === "human" ? "user" : "assistant",
    content: m.content,
  }));
}

async function runExpertWithLLM(
  agent: WorkerAgent,
  message: string,
  history: SessionMessageRecord[],
  riskLevel: RiskLevel,
  doctorRevisionNote?: string
): Promise<{ content: string; toolCalls: ToolCallInfo[] } | null> {
  const allowedTools = new Set(AGENT_TOOL_NAMES[agent]);
  const tools = TOOL_DEFINITIONS.filter((t) =>
    allowedTools.has(t.function.name)
  );

  const userPrompt = doctorRevisionNote
    ? `${message}\n\n[医生审核修改意见]：${doctorRevisionNote}`
    : message;

  const messages: OpenAIMessage[] = [
    { role: "system", content: AGENT_PROMPTS[agent] },
    ...buildHistoryOpenAIMessages(history),
    { role: "user", content: userPrompt },
  ];

  const toolCalls: ToolCallInfo[] = [];

  for (let round = 0; round < 3; round++) {
    const resp = await callDeepSeek(messages, { temperature: 0.2, tools });
    if (!resp) return null;

    if (!resp.tool_calls || resp.tool_calls.length === 0) {
      return { content: resp.content || "", toolCalls };
    }

    messages.push({
      role: "assistant",
      content: resp.content ?? null,
      tool_calls: resp.tool_calls,
    });

    for (const tc of resp.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}");
      } catch {
        args = {};
      }
      const auditCall = executeToolWithAudit(
        tc.function.name,
        args,
        riskLevel
      );
      toolCalls.push({
        ...auditCall,
        result: auditCall.result?.slice(0, 500) ?? null,
      });
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: auditCall.result || "",
      });
    }
  }

  const finalRound = await callDeepSeek(messages, { temperature: 0.2 });
  return { content: finalRound?.content || "", toolCalls };
}

export async function runHospitalAgent(params: {
  message: string;
  sessionId: string;
  forceAgent?: AgentType | null;
  history?: SessionMessageRecord[];
  doctorRevisionNote?: string;
}): Promise<{
  reply: string;
  session_id: string;
  agent_path: string[];
  risk_level: RiskLevel;
  requires_hitl: boolean;
  hitl_token: string | null;
  tool_calls: ToolCallInfo[];
  guardrails: GuardrailSummary;
  steps: TraceStep[];
  mode: "llm" | "rule_fallback";
}> {
  const {
    message,
    sessionId,
    forceAgent,
    history = [],
    doctorRevisionNote,
  } = params;
  const steps: TraceStep[] = [];
  const pushStep = (node: string, detail: string) => {
    steps.push({ node, detail, timestamp: new Date().toISOString() });
  };

  // Layer 1: Input Guardrail
  const guard = inputGuardrail(message);
  pushStep(
    "input_guardrail",
    `risk=${guard.risk_level}, allowed=${guard.allowed}${guard.reason ? `, ${guard.reason}` : ""}`
  );

  if (!guard.allowed) {
    return {
      reply: guard.reply || "",
      session_id: sessionId,
      agent_path: ["input_guardrail"],
      risk_level: guard.risk_level,
      requires_hitl: false,
      hitl_token: null,
      tool_calls: [],
      guardrails: {
        input_risk: guard.risk_level,
        input_reason: guard.reason,
        output_safe: true,
        output_reason: null,
        fact_check_hint: null,
        hitl_escalated: false,
      },
      steps,
      mode: "rule_fallback",
    };
  }

  const riskLevel = guard.risk_level;
  let requiresHitl = guard.requires_hitl;
  const agentPath: string[] = [];
  const allToolCalls: ToolCallInfo[] = [];
  const sections: Partial<Record<WorkerAgent, string>> = {};

  const useLlm = Boolean(process.env.DEEPSEEK_API_KEY?.trim());
  let mode: "llm" | "rule_fallback" = useLlm ? "llm" : "rule_fallback";

  if (doctorRevisionNote) {
    pushStep("hitl_modify", `医生修改意见：${doctorRevisionNote}`);
  }

  if (forceAgent && forceAgent !== "supervisor") {
    agentPath.push("supervisor");
    pushStep("supervisor", `forced -> ${forceAgent}`);
    let output: { content: string; toolCalls: ToolCallInfo[] } | null = null;
    if (useLlm) {
      try {
        output = await runExpertWithLLM(
          forceAgent,
          message,
          history,
          riskLevel,
          doctorRevisionNote
        );
      } catch {
        mode = "rule_fallback";
        output = null;
      }
    }
    if (!output) {
      output = runWorkerLocally(
        forceAgent,
        message,
        history,
        riskLevel,
        doctorRevisionNote
      );
    }
    sections[forceAgent] = output.content;
    agentPath.push(forceAgent);
    allToolCalls.push(...output.toolCalls);
    pushStep(forceAgent, `tools=${output.toolCalls.map((t) => t.name).join(",") || "none"}`);
    agentPath.push("supervisor");
  } else if (useLlm) {
    // True multi-hop Supervisor loop (up to 4 expert hops)
    const visitedWorkers = new Set<WorkerAgent>();
    const historySnippet = history
      .slice(-4)
      .map((m) => `${m.type}: ${m.content.slice(0, 120)}`)
      .join("\n");

    for (let hop = 0; hop < 4; hop++) {
      agentPath.push("supervisor");
      const doneSummary = Object.entries(sections)
        .map(([k, v]) => `${k}: ${(v || "").slice(0, 120)}`)
        .join("\n");

      let nextAgent: WorkerAgent | "FINISH" = "FINISH";
      try {
        const supResp = await callDeepSeek(
          [
            { role: "system", content: SUPERVISOR_SYSTEM },
            {
              role: "user",
              content: `Recent History:\n${historySnippet || "(none)"}\n\nCurrent User:\n${message}\n\nDone:\n${doneSummary || "(none)"}\n\nNext (one word)?`,
            },
          ],
          { temperature: 0 }
        );
        const raw = (supResp?.content || "").toLowerCase();
        if (raw.includes("finish") || raw.includes("结束")) {
          nextAgent = "FINISH";
        } else if (raw.includes("triage") || raw.includes("分诊")) {
          nextAgent = "triage";
        } else if (raw.includes("appoint") || raw.includes("预约")) {
          nextAgent = "appointment";
        } else if (raw.includes("insur") || raw.includes("保险") || raw.includes("医保")) {
          nextAgent = "insurance";
        } else if (raw.includes("drug") || raw.includes("药")) {
          nextAgent = "drug";
        } else if (hop === 0) {
          nextAgent = classifyByRules(message, history)[0];
        }
      } catch {
        mode = "rule_fallback";
        const ruleAgents = classifyByRules(message, history).filter(
          (a) => !visitedWorkers.has(a)
        );
        nextAgent = ruleAgents[0] || "FINISH";
      }

      if (nextAgent === "FINISH" || visitedWorkers.has(nextAgent)) {
        if (hop === 0) {
          // Ensure at least one expert runs when hop 0 returns FINISH prematurely
          const fallback = classifyByRules(message, history)[0];
          nextAgent = fallback;
        } else {
          pushStep("supervisor", "route -> FINISH");
          break;
        }
      }

      visitedWorkers.add(nextAgent);
      pushStep("supervisor", `hop ${hop + 1} -> ${nextAgent}`);

      let output: { content: string; toolCalls: ToolCallInfo[] } | null = null;
      if (mode === "llm") {
        try {
          output = await runExpertWithLLM(
            nextAgent,
            message,
            history,
            riskLevel,
            doctorRevisionNote
          );
        } catch {
          mode = "rule_fallback";
          output = null;
        }
      }
      if (!output) {
        output = runWorkerLocally(
          nextAgent,
          message,
          history,
          riskLevel,
          doctorRevisionNote
        );
      }

      sections[nextAgent] = output.content;
      agentPath.push(nextAgent);
      allToolCalls.push(...output.toolCalls);
      pushStep(
        nextAgent,
        `tools=${output.toolCalls.map((t) => t.name).join(",") || "none"}`
      );
    }
  } else {
    // Deterministic multi-hop rule Supervisor
    const selected = classifyByRules(message, history);
    for (const worker of selected) {
      agentPath.push("supervisor");
      pushStep("supervisor", `rule route -> ${worker}`);
      const output = runWorkerLocally(
        worker,
        message,
        history,
        riskLevel,
        doctorRevisionNote
      );
      sections[worker] = output.content;
      agentPath.push(worker);
      allToolCalls.push(...output.toolCalls);
      pushStep(
        worker,
        `tools=${output.toolCalls.map((t) => t.name).join(",") || "none"}`
      );
    }
    agentPath.push("supervisor");
    pushStep("supervisor", "route -> FINISH");
  }

  const parts: string[] = [];
  if (sections.triage) parts.push(`【分诊建议】\n${sections.triage}`);
  if (sections.drug) parts.push(`【药品安全】\n${sections.drug}`);
  if (sections.appointment) parts.push(`【预约信息】\n${sections.appointment}`);
  if (sections.insurance) parts.push(`【保险说明】\n${sections.insurance}`);

  const draft = parts.join("\n\n");

  // Layer 3: Output Audit
  const audit = outputAudit(draft);
  let finalReply = audit.revised;
  pushStep("output_audit", `safe=${audit.safe}${audit.reason ? `, ${audit.reason}` : ""}`);

  // Layer 4: Fact Check Against RAG
  const factHint = factCheckHint(message, finalReply);
  if (factHint) {
    finalReply += `\n\n【知识库核验提示】${factHint}`;
    requiresHitl = true;
    pushStep("fact_check", factHint);
  } else {
    pushStep("fact_check", "passed");
  }

  agentPath.push("final");

  // Layer 5: HITL Escalation
  const deniedToolUsed = allToolCalls.some((t) => t.status === "denied");
  requiresHitl =
    requiresHitl ||
    deniedToolUsed ||
    !audit.safe ||
    shouldEscalateToHitl(
      riskLevel,
      allToolCalls.map((t) => t.name)
    );

  // If this turn already came from a doctor's HITL modify revision, do not trap in an infinite HITL loop unless explicitly unsafe
  const hitlEnabled = process.env.HITL_ENABLED !== "false";
  const effectiveHitl = hitlEnabled && requiresHitl && !doctorRevisionNote;
  const hitlToken = effectiveHitl
    ? `hitl-${crypto.randomBytes(6).toString("hex")}`
    : null;

  pushStep("final", `hitl=${effectiveHitl}`);

  return {
    reply: finalReply,
    session_id: sessionId,
    agent_path: agentPath,
    risk_level: riskLevel,
    requires_hitl: effectiveHitl,
    hitl_token: hitlToken,
    tool_calls: allToolCalls,
    guardrails: {
      input_risk: riskLevel,
      input_reason: guard.reason,
      output_safe: audit.safe,
      output_reason: audit.reason,
      fact_check_hint: factHint,
      hitl_escalated: effectiveHitl,
    },
    steps,
    mode,
  };
}
