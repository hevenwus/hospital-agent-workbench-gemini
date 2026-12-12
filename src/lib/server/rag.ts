import fs from "node:fs";
import path from "node:path";

export interface MedicalDoc {
  id: string;
  content: string;
  category: string;
  keywords: string[];
}

const FALLBACK_DOCS: MedicalDoc[] = [
  {
    id: "drug-001",
    content:
      "阿司匹林与华法林联合使用会显著增加消化道及颅内出血风险，属于高风险相互作用，严禁患者自行常规联用。",
    category: "drug_interaction",
    keywords: ["aspirin", "warfarin", "阿司匹林", "华法林", "出血", "相互作用"],
  },
  {
    id: "drug-002",
    content:
      "布洛芬与小剂量阿司匹林同时服用可能削弱阿司匹林的心血管保护作用，如需联用应错开给药时间并遵医嘱。",
    category: "drug_interaction",
    keywords: ["ibuprofen", "aspirin", "布洛芬", "阿司匹林", "心血管", "相互作用"],
  },
  {
    id: "drug-003",
    content:
      "二甲双胍患者在接受含碘造影剂检查前通常需暂停用药并评估肾功能，以防乳酸酸中毒。",
    category: "drug_interaction",
    keywords: ["metformin", "contrast", "二甲双胍", "造影剂", "乳酸酸中毒"],
  },
  {
    id: "drug-004",
    content:
      "服用头孢菌素类抗生素期间及停药后7天内严禁饮酒，以免发生双硫仑样反应。",
    category: "drug_interaction",
    keywords: ["cephalosporin", "alcohol", "头孢", "酒精", "喝酒", "双硫仑"],
  },
  {
    id: "symptom-001",
    content:
      "头痛伴发热超过3天、颈项强直或突发剧烈头痛，建议尽快前往神经内科或急诊科就诊。",
    category: "symptom_guide",
    keywords: ["headache", "fever", "头痛", "头疼", "发烧", "低烧", "神经内科", "急诊"],
  },
  {
    id: "symptom-002",
    content:
      "胸痛、胸闷伴大汗或呼吸困难应立即前往急诊科；稳定性心悸可预约心内科。",
    category: "symptom_guide",
    keywords: ["chest pain", "胸痛", "胸闷", "心悸", "心内科", "急诊"],
  },
  {
    id: "appt-001",
    content: "门诊预约需提供患者就诊卡号/ID、目标科室及期望就诊日期。",
    category: "appointment_rule",
    keywords: ["appointment", "预约", "挂号", "号源", "门诊"],
  },
  {
    id: "appt-002",
    content:
      "专家门诊出诊安排：张敏主任医师（神经内科，周三上午、周五全天）；李明副主任医师（心内科，周一全天、周四上午）；王华主治医师（普通内科，周一至周五上午）。",
    category: "doctor_schedule",
    keywords: ["schedule", "出诊", "排班", "张敏", "李明", "王华", "医生"],
  },
  {
    id: "ins-001",
    content:
      "职工基本医疗保险在定点医院普通门诊统筹报销比例通常为70%-90%。",
    category: "insurance",
    keywords: ["insurance", "医保", "职工医保", "报销", "保险"],
  },
  {
    id: "ins-002",
    content: "城乡居民医保普通门诊报销比例一般为50%-70%。",
    category: "insurance",
    keywords: ["resident insurance", "居民医保", "报销", "保险"],
  },
  {
    id: "safety-001",
    content:
      "所有处方药及检验检查医嘱必须由具备执业资格的医师面诊后开具，AI 助手严禁开具处方。",
    category: "safety",
    keywords: ["prescription", "处方", "开药", "执业医师", "安全"],
  },
];

const SYNONYM_MAP: Record<string, string[]> = {
  aspirin: ["阿司匹林"],
  warfarin: ["华法林"],
  ibuprofen: ["布洛芬"],
  metformin: ["二甲双胍"],
  cephalosporin: ["头孢"],
  headache: ["头痛", "头疼"],
  fever: ["发烧", "低烧", "发热"],
  appointment: ["预约", "挂号", "号源"],
  schedule: ["出诊", "排班", "坐诊"],
  insurance: ["医保", "保险", "报销"],
  prescription: ["处方", "开药"],
};

class KeywordKnowledgeStore {
  private docs: MedicalDoc[] = [];

  constructor() {
    this.load();
  }

  private load() {
    try {
      const filePath = path.join(process.cwd(), "knowledge", "medical_docs.json");
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, "utf-8");
        const parsed = JSON.parse(raw) as MedicalDoc[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          this.docs = parsed;
          return;
        }
      }
    } catch {
      // Fallback to bundled docs
    }
    this.docs = FALLBACK_DOCS;
  }

  reload() {
    this.load();
  }

  getDocCount(): number {
    return this.docs.length;
  }

  search(query: string, topK = 3): Array<{ doc: MedicalDoc; score: number }> {
    const q = query.toLowerCase();
    const scored: Array<{ doc: MedicalDoc; score: number }> = [];

    for (const doc of this.docs) {
      let score = 0;
      const content = (doc.content || "").toLowerCase();
      for (const kw of doc.keywords || []) {
        const kwLow = kw.toLowerCase();
        if (q.includes(kwLow)) {
          score += 2.0;
        }
        const synonyms = SYNONYM_MAP[kwLow] || [];
        for (const syn of synonyms) {
          if (q.includes(syn.toLowerCase())) {
            score += 2.0;
          }
        }
      }
      for (const token of q.split(/\s+/)) {
        if (token && content.includes(token)) {
          score += 0.5;
        }
      }
      if (score > 0) {
        scored.push({ doc, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  asContext(query: string, topK = 3): string {
    const hits = this.search(query, topK);
    if (hits.length === 0) {
      return "（知识库暂无直接匹配条目，请谨慎回答并建议就医）";
    }
    return hits.map((h) => `- [${h.doc.id}] ${h.doc.content}`).join("\n");
  }
}

let store: KeywordKnowledgeStore | null = null;

export function getKnowledgeStore(): KeywordKnowledgeStore {
  if (!store) {
    store = new KeywordKnowledgeStore();
  }
  return store;
}
