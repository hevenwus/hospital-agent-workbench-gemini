import type { RiskLevel, ToolCallInfo } from "@/lib/types";
import { toolPermissionCheck } from "./guardrails";
import { getKnowledgeStore } from "./rag";

const MOCK_SLOTS: Record<string, string[]> = {
  神经内科: ["2026-12-11 09:00", "2026-12-11 14:30", "2026-12-12 10:00"],
  心内科: ["2026-12-11 08:30", "2026-12-11 15:00", "2026-12-12 09:30"],
  急诊: ["随时可挂号（24小时开放）"],
  普通内科: ["2026-12-11 09:30", "2026-12-11 11:00", "2026-12-12 09:00"],
  消化内科: ["2026-12-11 10:30", "2026-12-12 14:00"],
};

const MOCK_DOCTOR_SCHEDULES: Array<{
  name: string;
  title: string;
  department: string;
  schedule: string;
}> = [
  {
    name: "张敏",
    title: "主任医师",
    department: "神经内科",
    schedule: "周三上午 08:00-12:00、周五全天 08:00-17:00",
  },
  {
    name: "李明",
    title: "副主任医师",
    department: "心内科",
    schedule: "周一全天 08:00-17:00、周四上午 08:00-12:00",
  },
  {
    name: "王华",
    title: "主治医师",
    department: "普通内科",
    schedule: "周一至周五上午 08:00-12:00",
  },
  {
    name: "陈静",
    title: "副主任医师",
    department: "消化内科",
    schedule: "周二全天 08:00-17:00、周六上午 08:30-11:30",
  },
];

const MOCK_DRUG_INTERACTIONS: Array<{ drugs: [string, string]; result: string }> = [
  {
    drugs: ["阿司匹林", "华法林"],
    result: "高风险：联用显著增加出血风险，禁止常规联用。",
  },
  {
    drugs: ["布洛芬", "阿司匹林"],
    result: "中风险：可能削弱阿司匹林心血管保护作用，建议间隔服用并遵医嘱。",
  },
  {
    drugs: ["二甲双胍", "造影剂"],
    result: "高风险：造影前后需停用二甲双胍，防止乳酸酸中毒。",
  },
  {
    drugs: ["头孢", "酒精"],
    result: "高风险：头孢类抗生素与酒精同服可引发双硫仑样反应，服药及停药7天内严禁饮酒。",
  },
];

export function checkDrugInteraction(drugA: string, drugB: string): string {
  const a = drugA.trim();
  const b = drugB.trim();
  for (const item of MOCK_DRUG_INTERACTIONS) {
    const [d1, d2] = item.drugs;
    if ((a.includes(d1) && b.includes(d2)) || (a.includes(d2) && b.includes(d1))) {
      return item.result;
    }
  }
  const store = getKnowledgeStore();
  const ctx = store.asContext(`${a} ${b} 相互作用`);
  return `知识库检索结果：\n${ctx}\n\n（如无明确高风险记录，仍建议咨询药师或医生）`;
}

export function searchSymptomGuide(symptoms: string): string {
  const store = getKnowledgeStore();
  const ctx = store.asContext(symptoms);
  return `症状相关指南：\n${ctx}`;
}

export function queryAppointmentSlots(
  department: string,
  preferredDate?: string | null
): string {
  let dept = department.trim();
  let slots = MOCK_SLOTS[dept];
  if (!slots) {
    for (const [k, v] of Object.entries(MOCK_SLOTS)) {
      if (dept.includes(k) || k.includes(dept)) {
        slots = v;
        dept = k;
        break;
      }
    }
  }
  if (!slots) {
    return `未找到「${department}」的号源信息，请确认科室名称或转人工。`;
  }
  if (preferredDate) {
    const filtered = slots.filter((s) => s.includes(preferredDate));
    if (filtered.length > 0) {
      return `${dept} 在 ${preferredDate} 附近可用时段：${filtered.join(", ")}`;
    }
    return `${dept} 在 ${preferredDate} 暂无匹配号源。其他可用：${slots.join(", ")}`;
  }
  return `${dept} 当前可预约时段：${slots.join(", ")}`;
}

export function getDoctorSchedule(
  doctorName?: string | null,
  department?: string | null
): string {
  const docQuery = (doctorName || "").trim();
  const deptQuery = (department || "").trim();

  const matches = MOCK_DOCTOR_SCHEDULES.filter((d) => {
    if (docQuery && d.name.includes(docQuery)) return true;
    if (deptQuery && (d.department.includes(deptQuery) || deptQuery.includes(d.department))) {
      return true;
    }
    return !docQuery && !deptQuery;
  });

  if (matches.length === 0) {
    return `未找到「${docQuery || deptQuery}」的医生出诊信息，可咨询门诊导诊台。`;
  }

  return matches
    .map((d) => `${d.name}（${d.title} · ${d.department}）：${d.schedule}`)
    .join("\n");
}

export function checkInsuranceCoverage(
  service: string,
  insuranceType = "职工医保"
): string {
  const store = getKnowledgeStore();
  const ctx = store.asContext(`${insuranceType} ${service} 报销`);
  return `保险政策参考：\n${ctx}\n\n具体以当地定点医院结算为准。`;
}

export function medicalKnowledgeSearch(query: string): string {
  const store = getKnowledgeStore();
  return store.asContext(query);
}

export const TOOL_DEFINITIONS = [
  {
    type: "function" as const,
    function: {
      name: "check_drug_interaction",
      description: "检查两种药品之间是否存在已知相互作用。",
      parameters: {
        type: "object",
        properties: {
          drug_a: { type: "string", description: "第一种药品名称" },
          drug_b: { type: "string", description: "第二种药品名称" },
        },
        required: ["drug_a", "drug_b"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "search_symptom_guide",
      description: "根据症状描述检索分诊与就诊建议指南。",
      parameters: {
        type: "object",
        properties: {
          symptoms: { type: "string", description: "患者症状描述" },
        },
        required: ["symptoms"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "query_appointment_slots",
      description: "查询指定科室的可预约号源。",
      parameters: {
        type: "object",
        properties: {
          department: { type: "string", description: "医院科室名称" },
          preferred_date: {
            type: "string",
            description: "期望日期，例如 2026-12-12",
          },
        },
        required: ["department"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "get_doctor_schedule",
      description: "查询医生或指定科室的门诊出诊时间表（Day 2 课程工具）。",
      parameters: {
        type: "object",
        properties: {
          doctor_name: { type: "string", description: "医生姓名，如 张敏、李明" },
          department: { type: "string", description: "科室名称，如 神经内科" },
        },
        required: [],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "check_insurance_coverage",
      description: "查询某项服务在指定医保类型下的大致报销情况。",
      parameters: {
        type: "object",
        properties: {
          service: { type: "string", description: "医疗项目或科室" },
          insurance_type: { type: "string", description: "医保类型，默认职工医保" },
        },
        required: ["service"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "medical_knowledge_search",
      description: "通用医疗知识库检索。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词" },
        },
        required: ["query"],
      },
    },
  },
];

export function executeToolWithAudit(
  name: string,
  args: Record<string, unknown>,
  riskLevel: RiskLevel = "low"
): ToolCallInfo {
  const t0 = Date.now();
  if (!toolPermissionCheck(name, riskLevel)) {
    return {
      name,
      args,
      result: `【工具权限拦截】受限工具「${name}」禁止由 AI 直接调用，必须经执业医师线下或 HITL 审批。`,
      duration_ms: Date.now() - t0,
      status: "denied",
    };
  }

  try {
    let result: string;
    switch (name) {
      case "check_drug_interaction":
        result = checkDrugInteraction(
          String(args.drug_a ?? ""),
          String(args.drug_b ?? "")
        );
        break;
      case "search_symptom_guide":
        result = searchSymptomGuide(String(args.symptoms ?? ""));
        break;
      case "query_appointment_slots":
        result = queryAppointmentSlots(
          String(args.department ?? ""),
          args.preferred_date ? String(args.preferred_date) : null
        );
        break;
      case "get_doctor_schedule":
        result = getDoctorSchedule(
          args.doctor_name ? String(args.doctor_name) : null,
          args.department ? String(args.department) : null
        );
        break;
      case "check_insurance_coverage":
        result = checkInsuranceCoverage(
          String(args.service ?? ""),
          args.insurance_type ? String(args.insurance_type) : "职工医保"
        );
        break;
      case "medical_knowledge_search":
        result = medicalKnowledgeSearch(String(args.query ?? ""));
        break;
      default:
        return {
          name,
          args,
          result: `未知工具：${name}`,
          duration_ms: Date.now() - t0,
          status: "error",
        };
    }

    return {
      name,
      args,
      result,
      duration_ms: Date.now() - t0,
      status: "ok",
    };
  } catch (err) {
    return {
      name,
      args,
      result: `工具执行失败：${err instanceof Error ? err.message : String(err)}`,
      duration_ms: Date.now() - t0,
      status: "error",
    };
  }
}
