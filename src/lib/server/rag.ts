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
      "Aspirin and warfarin combination significantly increases bleeding risk.",
    category: "drug_interaction",
    keywords: ["aspirin", "warfarin", "阿司匹林", "华法林", "出血"],
  },
  {
    id: "symptom-001",
    content:
      "Headache with fever over 3 days or sudden severe headache: see neurology or ER.",
    category: "symptom_guide",
    keywords: ["headache", "fever", "头痛", "发烧", "低烧", "发热", "神经内科", "急诊"],
  },
  {
    id: "appt-001",
    content:
      "Outpatient booking needs patient ID, department, preferred date.",
    category: "appointment_rule",
    keywords: ["appointment", "预约", "挂号", "号源", "门诊"],
  },
  {
    id: "ins-001",
    content:
      "Employee medical insurance outpatient reimbursement typically 70%-90% at designated hospitals.",
    category: "insurance",
    keywords: ["insurance", "医保", "职工医保", "报销", "保险"],
  },
  {
    id: "safety-001",
    content:
      "Prescriptions must be issued by licensed physicians only. AI must not prescribe.",
    category: "safety",
    keywords: ["prescription", "处方", "开药", "执业医师"],
  },
];

const SYNONYM_MAP: Record<string, string[]> = {
  aspirin: ["阿司匹林"],
  warfarin: ["华法林"],
  headache: ["头痛", "头疼"],
  fever: ["发烧", "低烧", "发热"],
  appointment: ["预约", "挂号", "号源"],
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
    return hits.map((h) => `- ${h.doc.content}`).join("\n");
  }
}

let store: KeywordKnowledgeStore | null = null;

export function getKnowledgeStore(): KeywordKnowledgeStore {
  if (!store) {
    store = new KeywordKnowledgeStore();
  }
  return store;
}
