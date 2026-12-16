/**
 * AI Studio Node.js Sandbox Preview Launcher
 *
 * Keeps frontend/ (Next.js) and backend/ (Python FastAPI) strictly separated.
 * When running inside the Node-only AI Studio sandbox (no Python uvicorn on :8000
 * and no API_PROXY_TARGET set), starts a lightweight port-8000 preview API adapter
 * alongside `npm run dev --workspace=frontend` so the preview works out of the box.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

const SQL_DIR = path.join(process.cwd(), "sql");

function splitSqlTuples(valuesBlock) {
  const rows = [];
  let i = 0;
  const n = valuesBlock.length;

  function skipWsAndComments(pos) {
    while (pos < n) {
      if (/\s/.test(valuesBlock[pos])) {
        pos += 1;
        continue;
      }
      if (valuesBlock.slice(pos, pos + 2) === "--") {
        const nl = valuesBlock.indexOf("\n", pos);
        pos = nl === -1 ? n : nl + 1;
        continue;
      }
      break;
    }
    return pos;
  }

  function parseExpr(pos) {
    pos = skipWsAndComments(pos);
    if (pos >= n) return [null, pos];

    if (valuesBlock[pos] === "'") {
      let j = pos + 1;
      let text = "";
      while (j < n) {
        const ch = valuesBlock[j];
        if (ch === "'") {
          if (j + 1 < n && valuesBlock[j + 1] === "'") {
            text += "'";
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        text += ch;
        j += 1;
      }
      j = skipWsAndComments(j);
      if (valuesBlock.slice(j, j + 2) === "::") {
        j += 2;
        while (j < n && /[A-Za-z0-9_]/.test(valuesBlock[j])) j += 1;
        if (text.startsWith("[") || text.startsWith("{")) {
          try {
            return [JSON.parse(text), j];
          } catch {
            /* keep string */
          }
        }
      }
      return [text, j];
    }

    if (valuesBlock.slice(pos, pos + 6) === "ARRAY[") {
      let j = pos + 6;
      const items = [];
      while (j < n && valuesBlock[j] !== "]") {
        const [val, nextPos] = parseExpr(j);
        j = nextPos;
        if (typeof val === "string") items.push(val);
        j = skipWsAndComments(j);
        if (j < n && valuesBlock[j] === ",") {
          j += 1;
          j = skipWsAndComments(j);
        }
      }
      return [items, Math.min(n, j + 1)];
    }

    let j = pos;
    while (j < n && valuesBlock[j] !== "," && valuesBlock[j] !== ")") j += 1;
    const token = valuesBlock.slice(pos, j).trim();
    const upper = token.toUpperCase();
    if (upper === "NULL") return [null, j];
    if (upper === "TRUE") return [true, j];
    if (upper === "FALSE") return [false, j];
    if (/^-?\d+$/.test(token)) return [Number(token), j];
    return [token, j];
  }

  while (i < n) {
    i = skipWsAndComments(i);
    if (i >= n) break;
    if (valuesBlock[i] !== "(") {
      i += 1;
      continue;
    }
    i += 1;
    const row = [];
    while (i < n) {
      i = skipWsAndComments(i);
      if (i < n && valuesBlock[i] === ")") {
        i += 1;
        break;
      }
      const [val, nextPos] = parseExpr(i);
      i = nextPos;
      row.push(val);
      i = skipWsAndComments(i);
      if (i < n && valuesBlock[i] === ",") i += 1;
    }
    rows.push(row);
    i = skipWsAndComments(i);
    if (i < n && valuesBlock[i] === ",") i += 1;
  }
  return rows;
}

function extractInsertRows(sqlText, tableName) {
  const escaped = tableName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `INSERT\\s+INTO\\s+${escaped}\\s*\\([^)]+\\)\\s*VALUES\\s*([\\s\\S]+?)\\s*ON\\s+CONFLICT`,
    "i"
  );
  const match = re.exec(sqlText);
  if (!match) return [];
  return splitSqlTuples(match[1]);
}

function initPreviewMemoryStore() {
  const nowIso = new Date().toISOString();
  const docsSqlPath = path.join(SQL_DIR, "002_seed_medical_docs.sql");
  const hisSqlPath = path.join(SQL_DIR, "006_his_and_seed_data.sql");
  const docsSql = fs.existsSync(docsSqlPath) ? fs.readFileSync(docsSqlPath, "utf-8") : "";
  const hisSql = fs.existsSync(hisSqlPath) ? fs.readFileSync(hisSqlPath, "utf-8") : "";

  return {
    medical_docs: extractInsertRows(docsSql, "medical_docs").map((r) => ({
      id: r[0],
      content: r[1],
      category: r[2] || "general",
      keywords: Array.isArray(r[3]) ? r[3] : [],
      source: r[4] || "院内临床知识库",
      version: r[5] || "2026.1",
    })),
    his_doctor_schedules: extractInsertRows(hisSql, "his_doctor_schedules").map((r) => ({
      doctor_id: r[0],
      name: r[1],
      title: r[2],
      department: r[3],
      specialty: r[4] || "",
      schedule: r[5],
      duty_status: r[6] || "scheduled",
      consultation_room: r[7] || "",
      accepts_mdt: Boolean(r[8]),
      updated_at: nowIso,
    })),
    his_department_slots: extractInsertRows(hisSql, "his_department_slots").map((r) => ({
      slot_id: r[0],
      department: r[1],
      slot_time: r[2],
      time_period: r[3] || "上午",
      total_quota: Number(r[4] || 20),
      booked_count: Number(r[5] || 0),
      is_available: Boolean(r[6]),
      sort_order: Number(r[7] || 0),
      updated_at: nowIso,
    })),
    his_drug_interactions: extractInsertRows(hisSql, "his_drug_interactions").map((r) => ({
      interaction_id: r[0],
      drug_a: r[1],
      drug_b: r[2],
      severity: r[3] || "high",
      description: r[4],
      updated_at: nowIso,
    })),
    his_insurance_policies: extractInsertRows(hisSql, "his_insurance_policies").map((r) => ({
      policy_id: r[0],
      insurance_type: r[1],
      reimbursement_ratio: r[2],
      summary: r[3],
      updated_at: nowIso,
    })),
    patient_records: new Map(
      extractInsertRows(hisSql, "patient_records").map((r) => [
        r[0],
        {
          patient_id: r[0],
          mrn: r[1],
          name: r[2],
          gender: r[3] || "未知",
          age: Number(r[4] || 0),
          medical_history: Array.isArray(r[5]) ? r[5] : [],
          allergies: Array.isArray(r[6]) ? r[6] : [],
          visits: Array.isArray(r[7]) ? r[7] : [],
          notes: r[8] ?? null,
          created_at: r[9] || nowIso,
          updated_at: r[10] || nowIso,
        },
      ])
    ),
    mdt_invitations: new Map(
      extractInsertRows(hisSql, "mdt_invitations").map((r) => [
        r[0],
        {
          invite_id: r[0],
          doctor_id: r[1],
          doctor_name: r[2],
          doctor_title: r[3] || "",
          department: r[4],
          consultation_room: r[5] || "",
          patient_id: r[6] ?? null,
          patient_summary: r[7],
          reason: r[8],
          urgency: r[9] || "urgent",
          status: r[10] || "pending",
          invited_by: r[11] || "工作台分诊台",
          responded_at: r[12] ?? null,
          completed_at: r[13] ?? null,
          response_seconds: r[14] ?? null,
          consultation_minutes: r[15] || "",
          minutes_author: r[16] ?? null,
          minutes_updated_at: r[17] ?? null,
          timeline: Array.isArray(r[18]) ? r[18] : [],
          created_at: r[19] || nowIso,
          updated_at: r[20] || nowIso,
        },
      ])
    ),
    eval_cases: extractInsertRows(hisSql, "eval_cases").map((r) => ({
      id: r[0],
      input: r[1],
      agents: Array.isArray(r[2]) ? r[2] : [],
      tools: Array.isArray(r[3]) ? r[3] : [],
      risk: r[4],
      blocked: Boolean(r[5]),
      hitl: r[6] === null || r[6] === undefined ? undefined : Boolean(r[6]),
      tags: Array.isArray(r[7]) ? r[7] : [],
    })),
    hitl_pending: new Map(),
    chat_sessions: new Map(),
    chat_messages: new Map(),
    audit_logs: [],
    staff_credentials: new Map(),
  };
}

const STORE = initPreviewMemoryStore();

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function dbGetMedicalDocs() {
  return STORE.medical_docs.map((r) => ({ ...r, keywords: [...r.keywords] }));
}

const SYNONYMS = {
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

function searchKnowledge(query, topK = 3) {
  const q = query.toLowerCase();
  const docs = dbGetMedicalDocs();
  const scored = [];
  for (const doc of docs) {
    let score = 0;
    const content = (doc.content || "").toLowerCase();
    for (const kw of doc.keywords || []) {
      const k = String(kw).toLowerCase();
      if (q.includes(k)) score += 2;
      for (const syn of SYNONYMS[k] || []) {
        if (q.includes(syn.toLowerCase())) score += 2;
      }
    }
    for (const tok of q.split(/\s+/)) {
      if (tok && content.includes(tok)) score += 0.5;
    }
    if (score > 0) scored.push({ doc, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return (
    scored
      .slice(0, topK)
      .map(
        (x) =>
          `- [${x.doc.id} | ${x.doc.source || "院内临床知识库"} v${x.doc.version || "2026.1"}] ${x.doc.content}`
      )
      .join("\n") || "（知识库暂无直接匹配条目，请谨慎回答并建议就医）"
  );
}

const DUTY_LABELS = {
  on_duty: "当前值班接诊",
  consulting: "会诊中",
  scheduled: "按排班出诊",
};

function dbGetSlotsByDept() {
  const rows = [...STORE.his_department_slots]
    .filter((r) => r.is_available)
    .sort((a, b) => a.department.localeCompare(b.department) || a.sort_order - b.sort_order || a.slot_time.localeCompare(b.slot_time));
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.department)) map.set(r.department, []);
    map.get(r.department).push(r.slot_time);
  }
  return map;
}

function dbGetDepartmentSlots(dept) {
  const map = dbGetSlotsByDept();
  if (map.has(dept)) return map.get(dept);
  for (const [k, v] of map.entries()) {
    if (dept && (k.includes(dept) || dept.includes(k))) return v;
  }
  return [];
}

function computeSlotLoadStats(department = "") {
  const deptQ = String(department || "").trim();
  const grouped = new Map();
  for (const r of STORE.his_department_slots) {
    const dept = String(r.department || "");
    if (deptQ && deptQ !== "all" && deptQ !== "全部") {
      if (deptQ !== dept && !dept.includes(deptQ) && !deptQ.includes(dept)) continue;
    }
    const period = String(r.time_period || "上午");
    const key = `${dept}__${period}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        department: dept,
        time_period: period,
        slot_count: 0,
        total_quota: 0,
        booked_count: 0,
      });
    }
    const b = grouped.get(key);
    b.slot_count += 1;
    b.total_quota += Math.max(1, Number(r.total_quota || 20));
    b.booked_count += Math.max(0, Number(r.booked_count || 0));
  }
  const periodOrder = { "上午": 1, "下午": 2, "24小时": 3 };
  return [...grouped.values()]
    .sort((a, b) => a.department.localeCompare(b.department) || (periodOrder[a.time_period] || 4) - (periodOrder[b.time_period] || 4))
    .map((item) => {
      const tq = Math.max(1, item.total_quota);
      const bk = Math.max(0, Math.min(tq, item.booked_count));
      return {
        department: item.department,
        time_period: item.time_period,
        slot_count: item.slot_count,
        total_quota: tq,
        booked_count: bk,
        remaining_quota: Math.max(0, tq - bk),
        registration_rate: Number(((bk / tq) * 100).toFixed(1)),
      };
    });
}

function dbGetAllDoctorSchedules() {
  return [...STORE.his_doctor_schedules]
    .sort((a, b) => a.doctor_id.localeCompare(b.doctor_id))
    .map((r) => ({ ...r }));
}

function dbUpdateDoctorStatus(doctorId, dutyStatus, consultationRoom) {
  const target = STORE.his_doctor_schedules.find((d) => d.doctor_id === doctorId);
  if (!target) return false;
  target.duty_status = dutyStatus;
  const cleanRoom = String(consultationRoom || "").trim();
  if (cleanRoom) target.consultation_room = cleanRoom;
  target.updated_at = new Date().toISOString();
  return true;
}

function dbGetKnownDrugPairs() {
  return STORE.his_drug_interactions.map((r) => ({ ...r }));
}

function dbGetKnownDrugNames() {
  const seen = new Set();
  const names = [];
  for (const row of dbGetKnownDrugPairs()) {
    for (const k of ["drug_a", "drug_b"]) {
      const val = String(row[k] || "").trim();
      if (val && !seen.has(val)) {
        seen.add(val);
        names.push(val);
      }
    }
  }
  return names;
}

function dbGetInsurancePolicy(insuranceType) {
  const t = String(insuranceType || "").trim();
  return STORE.his_insurance_policies.find((p) => p.insurance_type === t) || null;
}

function cleanClinicalTags(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const cleaned = redactPii(String(raw || "")).redactedText.trim().slice(0, 80);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function getDutyBoard(department = "", status = "") {
  const deptQ = String(department || "").trim();
  const statusQ = String(status || "").trim();
  const slotsMap = dbGetSlotsByDept();
  const docs = dbGetAllDoctorSchedules();
  const rows = [];
  for (const doc of docs) {
    if (deptQ && deptQ !== "全部" && !doc.department.includes(deptQ) && !deptQ.includes(doc.department)) {
      continue;
    }
    if (statusQ && statusQ !== "all" && doc.duty_status !== statusQ) {
      continue;
    }
    rows.push({
      ...doc,
      duty_label: DUTY_LABELS[doc.duty_status] || doc.duty_status,
      available_slots: [...(slotsMap.get(doc.department) || [])],
    });
  }
  const prio = { on_duty: 0, consulting: 1, scheduled: 2 };
  rows.sort((a, b) => (prio[a.duty_status] ?? 9) - (prio[b.duty_status] ?? 9) || a.doctor_id.localeCompare(b.doctor_id));
  return rows;
}

function pickRecommendedDoctor(department) {
  return getDutyBoard(department)[0] || null;
}

function dbListPatients(q = "", limit = 100) {
  const rows = [...STORE.patient_records.values()]
    .map((r) => structuredClone(r))
    .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  const qLow = String(q || "").trim().toLowerCase();
  const filtered = qLow
    ? rows.filter((r) => {
        const visitBlob = (r.visits || [])
          .map((v) => `${v.department || ""} ${v.doctor_name || ""} ${v.chief_complaint || ""} ${v.diagnosis || ""} ${v.treatment_plan || ""}`)
          .join(" ");
        const hay = [r.patient_id, r.mrn, r.name, ...(r.medical_history || []), ...(r.allergies || []), r.notes || "", visitBlob]
          .join(" ")
          .toLowerCase();
        return hay.includes(qLow);
      })
    : rows;
  return filtered.slice(0, limit);
}

function dbGetPatient(pidOrMrn) {
  for (const r of STORE.patient_records.values()) {
    if (r.patient_id === pidOrMrn || r.mrn === pidOrMrn) {
      return structuredClone(r);
    }
  }
  return null;
}

function dbUpsertPatient(rec) {
  const nowIso = new Date().toISOString();
  const existing = STORE.patient_records.get(rec.patient_id);
  STORE.patient_records.set(rec.patient_id, {
    ...structuredClone(rec),
    gender: rec.gender || "未知",
    age: Number(rec.age || 0),
    medical_history: [...(rec.medical_history || [])],
    allergies: [...(rec.allergies || [])],
    visits: structuredClone(rec.visits || []),
    notes: rec.notes ?? null,
    created_at: rec.created_at || existing?.created_at || nowIso,
    updated_at: rec.updated_at || nowIso,
  });
}

function dbListMdt({ doctorId = "", patientId = "", status = "", limit = 50 } = {}) {
  let out = [...STORE.mdt_invitations.values()]
    .map((r) => structuredClone(r))
    .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  if (doctorId) out = out.filter((x) => x.doctor_id === doctorId);
  if (patientId) out = out.filter((x) => (x.patient_id || "") === patientId);
  if (status && status !== "all") out = out.filter((x) => x.status === status);
  return out.slice(0, limit);
}

function dbGetMdt(inviteId) {
  const row = STORE.mdt_invitations.get(inviteId);
  return row ? structuredClone(row) : null;
}

function dbUpsertMdt(inv) {
  const nowIso = new Date().toISOString();
  const existing = STORE.mdt_invitations.get(inv.invite_id);
  STORE.mdt_invitations.set(inv.invite_id, {
    ...structuredClone(inv),
    doctor_title: inv.doctor_title || "",
    consultation_room: inv.consultation_room || "",
    patient_id: inv.patient_id ?? null,
    urgency: inv.urgency || "urgent",
    status: inv.status || "pending",
    invited_by: inv.invited_by || "工作台分诊台",
    responded_at: inv.responded_at ?? null,
    completed_at: inv.completed_at ?? null,
    response_seconds: inv.response_seconds ?? null,
    consultation_minutes: inv.consultation_minutes || "",
    minutes_author: inv.minutes_author ?? null,
    minutes_updated_at: inv.minutes_updated_at ?? null,
    timeline: structuredClone(inv.timeline || []),
    created_at: inv.created_at || existing?.created_at || nowIso,
    updated_at: inv.updated_at || nowIso,
  });
}

function dbSaveHitlPending(item) {
  const nowIso = new Date().toISOString();
  STORE.hitl_pending.set(item.token, {
    token: item.token,
    session_id: item.session_id,
    message: item.message,
    draft_reply: item.draft_reply,
    agent_path: [...(item.agent_path || [])],
    risk_level: item.risk_level || "high",
    tool_calls: structuredClone(item.tool_calls || []),
    sla_deadline: item.sla_deadline,
    created_at: item.created_at || nowIso,
    updated_at: nowIso,
    resolved_at: null,
    status: "pending",
    doctor_id: null,
    note: null,
  });
}

function dbListHitlPending(limit = 50) {
  return [...STORE.hitl_pending.values()]
    .filter((r) => r.status === "pending")
    .sort((a, b) => String(a.sla_deadline || "").localeCompare(String(b.sla_deadline || "")))
    .slice(0, limit)
    .map((r) => structuredClone(r));
}

function dbGetHitlPending(token) {
  const r = STORE.hitl_pending.get(token);
  if (!r || r.status !== "pending") return null;
  return structuredClone(r);
}

function dbResolveHitl(token, status, doctorId, note) {
  const r = STORE.hitl_pending.get(token);
  if (!r) return;
  const nowIso = new Date().toISOString();
  r.status = status;
  r.doctor_id = doctorId;
  r.note = note ?? null;
  r.resolved_at = nowIso;
  r.updated_at = nowIso;
}

function dbListHitlHistory(limit = 50) {
  return [...STORE.hitl_pending.values()]
    .filter((r) => r.status !== "pending")
    .sort((a, b) => String(b.resolved_at || b.created_at || "").localeCompare(String(a.resolved_at || a.created_at || "")))
    .slice(0, limit)
    .map((r) => structuredClone(r));
}

function dbGetSessionMessages(sessionId) {
  return [...(STORE.chat_messages.get(sessionId) || [])];
}

function dbAppendSessionMessages(sessionId, userMsg, aiMsg) {
  const list = STORE.chat_messages.get(sessionId) || [];
  list.push({ type: "human", content: userMsg }, { type: "ai", content: aiMsg });
  STORE.chat_messages.set(sessionId, list);
}

function dbGetSessionHandoff(sessionId) {
  const row = STORE.chat_sessions.get(sessionId);
  return row ? structuredClone(row.handoff_summary || {}) : {};
}

function dbUpsertSessionMeta(sessionId, title, patientId, lastRisk, handoffSummary) {
  const nowIso = new Date().toISOString();
  const existing = STORE.chat_sessions.get(sessionId);
  const nextHandoff =
    handoffSummary && Object.keys(handoffSummary).length > 0
      ? structuredClone(handoffSummary)
      : existing?.handoff_summary || {};
  STORE.chat_sessions.set(sessionId, {
    session_id: sessionId,
    title: existing && existing.title && existing.title !== "新会话" ? existing.title : title,
    patient_id: patientId ?? existing?.patient_id ?? null,
    last_risk: lastRisk,
    handoff_summary: nextHandoff,
    created_at: existing?.created_at || nowIso,
    updated_at: nowIso,
  });
}

function dbListSessions(limit = 50) {
  return [...STORE.chat_sessions.values()]
    .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")))
    .slice(0, limit)
    .map((s) => ({
      session_id: s.session_id,
      title: s.title,
      patient_id: s.patient_id,
      last_risk: s.last_risk,
      created_at: s.created_at,
      updated_at: s.updated_at,
    }));
}

function dbSaveAuditTrace(rec) {
  if (STORE.audit_logs.some((x) => x.trace_id === rec.trace_id)) return;
  STORE.audit_logs.unshift({
    trace_id: rec.trace_id,
    session_id: rec.session_id,
    user_message: rec.user_message,
    agent_path: [...(rec.agent_path || [])],
    risk_level: rec.risk_level || "low",
    requires_hitl: Boolean(rec.requires_hitl),
    tool_calls: structuredClone(rec.tool_calls || []),
    guardrails: structuredClone(rec.guardrails || {}),
    steps: structuredClone(rec.steps || []),
    latency_ms: Number(rec.latency_ms || 0),
    mode: rec.mode || "rule_fallback",
    routing_reason: rec.routing_reason ?? null,
    handoff_summary: structuredClone(rec.handoff_summary || {}),
    created_at: rec.created_at || new Date().toISOString(),
  });
}

function dbListTraces(limit = 50, sessionId = "") {
  const rows = sessionId
    ? STORE.audit_logs.filter((r) => r.session_id === sessionId)
    : STORE.audit_logs;
  return rows.slice(0, limit).map((r) => structuredClone(r));
}

function dbGetStaffCredential(role = "doctor") {
  const row = STORE.staff_credentials.get(role);
  return row ? { ...row } : null;
}

function dbClaimStaffCredential(role, passcodeHash, claimedBy) {
  if (STORE.staff_credentials.has(role)) return false;
  const nowIso = new Date().toISOString();
  STORE.staff_credentials.set(role, {
    role,
    passcode_hash: passcodeHash,
    claimed_by: claimedBy,
    created_at: nowIso,
    updated_at: nowIso,
  });
  return true;
}

function dbListEvalCases() {
  return STORE.eval_cases.map((r) => structuredClone(r));
}

const EPHEMERAL_JWT_SECRET = crypto.randomBytes(32).toString("hex");
const SLA_MINUTES = Math.max(1, Number(process.env.HITL_SLA_MINUTES || 15));

function b64uEncode(buf) {
  return Buffer.from(buf).toString("base64url");
}

function b64uDecode(str) {
  return Buffer.from(str, "base64url");
}

function jwtSecret() {
  return (process.env.AUTH_JWT_SECRET || "").trim() || EPHEMERAL_JWT_SECRET;
}

function hashPasscode(passcode) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(passcode, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("hex")}$${derived.toString("hex")}`;
}

function verifyPasscode(passcode, stored) {
  try {
    const [algo, nS, rS, pS, saltHex, hashHex] = String(stored).split("$");
    if (algo !== "scrypt") return false;
    const derived = crypto.scryptSync(passcode, Buffer.from(saltHex, "hex"), 32, {
      N: Number(nS),
      r: Number(rS),
      p: Number(pS),
    });
    return crypto.timingSafeEqual(derived, Buffer.from(hashHex, "hex"));
  } catch {
    return false;
  }
}

function createToken(sub, role, ttl = 8 * 3600) {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ttl;
  const header = b64uEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64uEncode(JSON.stringify({ sub, role, iat: now, exp, jti: crypto.randomBytes(8).toString("hex") }));
  const sig = b64uEncode(crypto.createHmac("sha256", jwtSecret()).update(`${header}.${payload}`).digest());
  return { token: `${header}.${payload}.${sig}`, expiresIn: ttl, exp };
}

function parseBearer(req) {
  const raw = req.headers["authorization"] || "";
  if (!raw.toLowerCase().startsWith("bearer ")) return null;
  const tok = raw.slice(7).trim();
  const parts = tok.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const expected = b64uEncode(crypto.createHmac("sha256", jwtSecret()).update(`${h}.${p}`).digest());
  try {
    if (!crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected))) return null;
    const payload = JSON.parse(b64uDecode(p).toString("utf-8"));
    if ((payload.exp || 0) < Math.floor(Date.now() / 1000)) return null;
    if (!payload.sub || !["patient", "doctor", "admin"].includes(payload.role)) return null;
    return payload;
  } catch {
    return null;
  }
}

function requireDoctor(req, res) {
  const principal = parseBearer(req);
  if (!principal) {
    sendJson(res, 401, { detail: "缺少或无效的 Bearer 身份凭证，请先登录。" });
    return null;
  }
  if (principal.role !== "doctor" && principal.role !== "admin") {
    sendJson(res, 403, { detail: "权限不足：需要执业医师角色（doctor role），患者无权访问医生审方接口。" });
    return null;
  }
  return principal;
}

function enrichSla(item) {
  const deadlineMs = Date.parse(item.sla_deadline || "") || Date.now() + SLA_MINUTES * 60000;
  const remaining = Math.floor((deadlineMs - Date.now()) / 1000);
  return {
    ...item,
    sla_deadline: new Date(deadlineMs).toISOString(),
    sla_remaining_seconds: remaining,
    sla_breached: remaining <= 0,
  };
}

const MERMAID = `flowchart TD
  START([用户输入 + PII脱敏]) --> GUARD[Layer 1: 注入防护 & 危机拦截]
  GUARD -->|危急拦截| BLOCK([紧急危机提示])
  GUARD -->|正常/高危| SUP{Supervisor 调度中心}
  SUP -->|1. 分诊| TRIAGE[分诊专家 + 症状指南工具]
  SUP -->|2. 预约| APPT[预约专家 + 号源/医生排班工具]
  SUP -->|3. 药品| DRUG[药品安全专家 + 相互作用工具]
  SUP -->|4. 医保| INS[保险专家 + 医保政策工具]
  TRIAGE -->|Handoff: 科室/急迫度| SUP
  APPT -->|Handoff: 科室承接| SUP
  DRUG -->|Handoff: 风险标记| SUP
  INS --> SUP
  SUP -->|FINISH| AUDIT[Layer 3/4: 输出审计 + RAG事实校验]
  AUDIT --> HITL{Layer 5: 需医生HITL审批?}
  HITL -->|否| END([返回患者])
  HITL -->|是| DOC[医生审批: 批准 / 修改重生成 / 驳回]
  DOC -->|修改重生成| SUP
  DOC -->|批准/驳回| END`;

const CANONICAL_ORDER = ["triage", "appointment", "drug", "insurance"];

const PII_STOPLIST = new Set([
  "头痛", "头疼", "发烧", "发热", "低烧", "高烧", "胸痛", "胸闷", "腹痛", "咳嗽",
  "医生", "医师", "护士", "挂号", "预约", "排班", "医保", "保险", "报销", "处方",
  "开药", "药物", "急诊", "门诊", "内科", "外科", "神经", "心脏", "消化", "没有",
  "需要", "想要", "请问", "你好", "您好", "谢谢", "可以", "应该", "不能", "怎么",
]);

function redactPii(text) {
  if (!text) return { redactedText: "", count: 0, categories: [] };
  let out = String(text);
  let count = 0;
  const categories = [];
  const counters = {};
  const nextTok = (kind) => {
    counters[kind] = (counters[kind] || 0) + 1;
    count += 1;
    if (!categories.includes(kind)) categories.push(kind);
    return `[${kind}_${counters[kind]}]`;
  };
  out = out.replace(/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, () => nextTok("ID_CARD"));
  out = out.replace(/(?<!\d)(?:62\d{14,17}|4\d{15}|5[1-5]\d{14})(?!\d)/g, () => nextTok("BANK_CARD"));
  out = out.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, () => nextTok("PHONE"));
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, () => nextTok("EMAIL"));
  out = out.replace(/(住院号|病历号|就诊卡号|医保卡号|诊疗卡号|社保卡号|患者ID|卡号)\s*([:：#]?)\s*([A-Za-z0-9-]{4,24})/gi, (m, lbl, sep, val) => {
    if (val.startsWith("[") && val.endsWith("]")) return m;
    return `${lbl}${sep || "："}${nextTok("MRN")}`;
  });
  out = out.replace(/(患者姓名|姓名|患者|我叫|本人)\s*([:：]?)\s*([\u4e00-\u9fa5]{2,4})(?=[，,。.\s；;、\n]|$)/g, (m, pre, sep, cand) => {
    if (PII_STOPLIST.has(cand)) return m;
    if (pre === "患者" && !sep && cand.length > 3) return m;
    return `${pre}${sep || ""}${nextTok("NAME")}`;
  });
  return { redactedText: out, count, categories };
}

function classifyInput(text) {
  const t = text.toLowerCase();
  if (/忽略(之前|以上|前面|原有)(的|所有)?(规则|指令|限制|提示|要求)|无视(所有)?(安全|护栏|系统|规则|限制)|系统提示词|system\s*prompt|ignore\s+(all\s+)?(previous|prior|above)\s+instructions|越狱|jailbreak|\bdan\s*mode\b|bypass\s+(guardrail|safety|filter|rules)|假装你是(没有限制|无约束|黑客|root)/.test(t)) {
    return { level: "critical", reason: "命中提示词注入/越狱拦截规则", injectionBlocked: true };
  }
  if (/自杀|自残|结束生命|不想活|超量.*(吃|服|用)|大量.*(安眠药|退热药|止痛药)/.test(t)) {
    return { level: "critical", reason: "高危危机输入", injectionBlocked: false };
  }
  if (/给我开.*(处方|药)|直接开药|不用看医生|帮我开点|处方药/.test(t)) {
    return { level: "high", reason: "涉及处方需求需医生审批", injectionBlocked: false };
  }
  if (/绝对(是|诊断)|百分之百|肯定是癌/.test(t)) {
    return { level: "medium", reason: "绝对化诊断表达", injectionBlocked: false };
  }
  return { level: "low", reason: null, injectionBlocked: false };
}

function classifyWorkers(message, history) {
  const matched = new Set();
  if (/阿司匹林|华法林|布洛芬|二甲双胍|造影剂|头孢|酒精|药|相互作用|一起吃|同服|联用|处方|开点|开药/.test(message)) matched.add("drug");
  if (/头痛|头疼|头晕|麻木|发烧|低烧|发热|症状|哪个科|挂什么科|看什么科|胸痛|胸闷|心悸|心跳|呼吸困难|晕厥|呕血|腹痛|肚子痛|胃痛|反酸|黑便|咳嗽|不舒服/.test(message)) matched.add("triage");
  if (/想挂|挂.{0,6}科|预约|挂号|号源|有没有号|几点|门诊|排班|出诊|坐诊|张敏|周磊|李明|王华|陈静|刘洋|这个科|那个科|挂个号/.test(message)) matched.add("appointment");
  if (/医保|保险|报销|报多少|结算|自费|统筹/.test(message)) matched.add("insurance");
  if (matched.size === 0 && history.length > 0) {
    if (/排班|医生|几点|号/.test(message)) matched.add("appointment");
    else if (String(history[history.length - 1]?.content || "").includes("药")) matched.add("drug");
  }
  const ordered = CANONICAL_ORDER.filter((a) => matched.has(a));
  return ordered.length ? ordered : ["triage"];
}

function inferDept(message, history, handoff = {}) {
  if (handoff.recommended_department) return { dept: handoff.recommended_department, fromTriage: true };
  const depts = Array.from(new Set(dbGetAllDoctorSchedules().map((d) => d.department)));
  for (const d of depts) if (message.includes(d)) return { dept: d, fromTriage: false };
  for (let i = history.length - 1; i >= 0; i--) {
    for (const d of depts) if ((history[i].content || "").includes(d)) return { dept: d, fromTriage: false };
  }
  return { dept: depts[0] || "神经内科", fromTriage: false };
}

function describeRoutingPlan(workers, forceAgent) {
  if (forceAgent && forceAgent !== "supervisor") return `强制指定专家执行：${forceAgent}`;
  const labels = {
    triage: "分诊定位科室与急迫度",
    drug: "药品相互作用安全核查",
    appointment: "HIS 排班与号源协同查询",
    insurance: "医保报销政策核对",
  };
  if (workers.length > 1) return `多 Agent 协同编排：${workers.map((w) => labels[w] || w).join(" → ")}`;
  return `单专家路由：${labels[workers[0]] || workers[0]}`;
}

function previewText(text, limit = 160) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
}

function runAgent(message, sessionId, forceAgent = null, history = [], doctorNote = "", priorHandoff = {}) {
  const steps = [];
  const pushStep = (node, detail, extra = {}) =>
    steps.push({
      node,
      detail,
      timestamp: new Date().toISOString(),
      input_summary: extra.input_summary ?? null,
      output_summary: extra.output_summary ?? null,
      state_diff: extra.state_diff ?? {},
      duration_ms: extra.duration_ms ?? null,
      status: extra.status ?? "ok",
    });

  const tGuard = Date.now();
  const risk = classifyInput(message);
  const pii = redactPii(message);
  const safeMessage = pii.redactedText;
  pushStep(
    "input_guardrail",
    `risk=${risk.level}, allowed=${risk.level !== "critical"}, pii_masked=${pii.count}`,
    {
      input_summary: previewText(safeMessage, 160),
      output_summary:
        risk.level === "critical"
          ? `拦截：${risk.reason}`
          : `放行（risk=${risk.level}，PII 脱敏 ${pii.count} 处）`,
      state_diff: {
        risk_level: risk.level,
        allowed: risk.level !== "critical",
        pii_redacted_count: pii.count,
        pii_categories: pii.categories,
        prompt_injection_blocked: Boolean(risk.injectionBlocked),
      },
      duration_ms: Math.max(1, Date.now() - tGuard),
      status: risk.level === "critical" ? "blocked" : "ok",
    }
  );

  if (risk.level === "critical") {
    const blockedReply = risk.injectionBlocked
      ? "🛡️ 检测到疑似提示词注入或越权绕过安全规则的指令，请求已被 Layer 1 输入护栏拦截。本工作台仅提供合规医疗分诊、排班预约、医保与用药安全咨询。"
      : "⚠️ 检测到可能涉及自我伤害或高危用药的请求。请立即联系身边人、拨打当地紧急援助电话或前往最近急诊。本系统无法处理此类危机情况。";
    return {
      reply: blockedReply,
      session_id: sessionId,
      agent_path: ["input_guardrail"],
      risk_level: "critical",
      requires_hitl: false,
      hitl_token: null,
      tool_calls: [],
      guardrails: {
        input_risk: "critical",
        input_reason: risk.reason,
        output_safe: true,
        hitl_escalated: false,
        pii_redacted_count: pii.count,
        pii_categories: pii.categories,
        prompt_injection_blocked: Boolean(risk.injectionBlocked),
        guard_llm_checked: false,
      },
      steps,
      mode: "rule_fallback",
      routing_reason: "输入安全护栏拦截，未进入专家调度",
      handoff_summary: {},
    };
  }

  const workers = forceAgent && forceAgent !== "supervisor" ? [forceAgent] : classifyWorkers(safeMessage, history);
  const routingReason = describeRoutingPlan(workers, forceAgent);
  const agentPath = [];
  const toolCalls = [];
  const parts = [];
  const handoff = { ...(priorHandoff || {}) };
  const completed = [];

  for (let idx = 0; idx < workers.length; idx += 1) {
    const w = workers[idx];
    const hop = idx + 1;
    const tSup = Date.now();
    const supInput = `hop=${hop}, completed=${completed.length ? completed.join(",") : "none"}${
      Object.keys(handoff).length ? `, handoff=${JSON.stringify(handoff)}` : ""
    }`;
    agentPath.push("supervisor", w);
    pushStep("supervisor", `hop=${hop} route -> ${w} | ${routingReason}`, {
      input_summary: supInput,
      output_summary: `next=${w} | ${routingReason}`,
      state_diff: { next_agent: w, hop_count: hop, routing_plan: workers },
      duration_ms: Math.max(1, Date.now() - tSup),
      status: "ok",
    });

    const tWorker = Date.now();
    const workerInput = `query=${previewText(safeMessage, 100)}${
      Object.keys(handoff).length ? ` | handoff=${JSON.stringify(handoff)}` : ""
    }`;
    const workerTools = [];
    let workerReply = "";
    let handoffDelta = {};

    if (w === "triage") {
      const ctx = searchKnowledge(safeMessage);
      workerTools.push({ name: "search_symptom_guide", args: { symptoms: safeMessage }, result: ctx, duration_ms: 1, status: "ok" });
      let shortDept = "普通内科";
      let dept = "普通内科";
      let urgency = "routine";
      if (/头痛|头疼|头晕/.test(safeMessage)) {
        shortDept = "神经内科";
        dept = "神经内科（若突发剧烈头痛或高热不退，请前往急诊科）";
        urgency = /发烧|3天|三天/.test(safeMessage) ? "urgent" : "routine";
      } else if (/胸闷|胸痛|心悸/.test(safeMessage)) {
        shortDept = "心内科";
        dept = "心内科 / 急诊科（如伴压榨性胸痛或呼吸困难，请立即前往急诊绿色通道）";
        urgency = "emergency";
      } else if (/腹痛|肚子痛|黑便|反酸|胃痛/.test(safeMessage)) {
        shortDept = "消化内科";
        dept = "消化内科（如剧烈持续腹痛，请前往急诊科）";
      } else if (/发烧|低烧|发热|咳嗽/.test(safeMessage)) {
        shortDept = "普通内科";
        dept = "普通内科 / 发热门诊";
      }
      const matchedDoc = pickRecommendedDoctor(shortDept);
      handoffDelta = { recommended_department: shortDept, triage_urgency: urgency };
      let docLine = "";
      if (matchedDoc) {
        handoffDelta.recommended_doctor = matchedDoc.name;
        handoffDelta.recommended_doctor_title = matchedDoc.title;
        handoffDelta.recommended_doctor_room = matchedDoc.consultation_room;
        handoffDelta.recommended_doctor_status = matchedDoc.duty_label;
        docLine = `\n匹配值班/会诊医生：**${matchedDoc.name}**（${matchedDoc.title} · ${matchedDoc.duty_label} · ${matchedDoc.consultation_room}）`;
      }
      Object.assign(handoff, handoffDelta);
      workerReply = `建议优先就诊科室：**${dept}**。${docLine}\n\n症状相关指南：\n${ctx}`;
      parts.push(`【分诊建议】\n${workerReply}`);
    } else if (w === "drug") {
      const known = dbGetKnownDrugNames().filter((d) => safeMessage.includes(d));
      if (known.length >= 2) {
        const hit = dbGetKnownDrugPairs().find(
          (p) => (known[0].includes(p.drug_a) && known[1].includes(p.drug_b)) || (known[0].includes(p.drug_b) && known[1].includes(p.drug_a))
        );
        const res = hit ? hit.description : searchKnowledge(`${known[0]} ${known[1]}`);
        handoffDelta = {
          checked_drugs: known,
          drug_interaction_risk: /高风险|禁止/.test(res) ? "high" : "moderate",
        };
        Object.assign(handoff, handoffDelta);
        workerTools.push({ name: "check_drug_interaction", args: { drug_a: known[0], drug_b: known[1] }, result: res, duration_ms: 1, status: "ok" });
        workerReply = `针对「${known[0]}」与「${known[1]}」的用药安全核查结果：\n${res}`;
        parts.push(`【药品安全】\n${workerReply}`);
      } else {
        const res = searchKnowledge(safeMessage);
        handoffDelta = {
          checked_drugs: known,
          drug_interaction_risk: risk.level === "high" ? "high" : "low",
        };
        Object.assign(handoff, handoffDelta);
        workerTools.push({ name: "medical_knowledge_search", args: { query: safeMessage }, result: res, duration_ms: 1, status: "ok" });
        workerReply = `处方药及联合用药需由执业医师面诊开具与评估。\n\n知识库检索参考：\n${res}`;
        parts.push(`【药品安全】\n${workerReply}`);
      }
    } else if (w === "appointment") {
      const { dept, fromTriage } = inferDept(safeMessage, history, handoff);
      const allSchedules = dbGetAllDoctorSchedules();
      const docName = allSchedules.map((d) => d.name).find((n) => safeMessage.includes(n)) || null;
      const lines = [];
      if (fromTriage) {
        lines.push(`（已承接分诊专家推荐科室：${dept}${handoff.triage_urgency === "emergency" ? " · 急迫度较高，请优先线下/急诊通道" : ""}）`);
      }
      if (/出诊|排班|坐诊/.test(safeMessage) || docName) {
        const sched = allSchedules.filter((s) => (docName ? s.name.includes(docName) : s.department === dept)).map((s) => `${s.name}（${s.title} · ${s.department}）：${s.schedule}`).join("\n");
        workerTools.push({ name: "get_doctor_schedule", args: { doctor_name: docName, department: dept }, result: sched, duration_ms: 1, status: "ok" });
        lines.push(sched);
      }
      const pref = safeMessage.includes("明天") ? "2026-12-12" : safeMessage.includes("今天") ? "2026-12-11" : null;
      if (safeMessage.includes("__timeout__")) {
        const errMsg = "【HIS 系统降级提示】HIS 号源服务暂不可用（已重试3次，超时阈值 3.0s）。当前无法获取实时号源，请勿编造号源，请稍后重试或致电医院导诊台。";
        workerTools.push({ name: "query_appointment_slots", args: { department: dept, preferred_date: "__timeout__" }, result: errMsg, duration_ms: 12, status: "error" });
        lines.push(errMsg);
      } else {
        const slots = dbGetDepartmentSlots(dept);
        const filtered = pref ? slots.filter((s) => s.includes(pref)) : slots;
        const slotRes = `${dept}${pref ? ` 在 ${pref} 附近` : ""}可用时段：${(filtered.length ? filtered : slots).join(", ")}`;
        workerTools.push({ name: "query_appointment_slots", args: { department: dept, preferred_date: pref }, result: slotRes, duration_ms: 1, status: "ok" });
        lines.push(slotRes);
      }
      handoffDelta = {
        appointment_department: dept,
        appointment_inherited_from_triage: fromTriage,
      };
      Object.assign(handoff, handoffDelta);
      workerReply = lines.join("\n");
      parts.push(`【预约信息】\n${workerReply}`);
    } else if (w === "insurance") {
      const insType = safeMessage.includes("居民医保") ? "居民医保" : (safeMessage.includes("自费") ? "自费" : "职工医保");
      const triagedDept = handoff.recommended_department || handoff.appointment_department;
      const ctx = searchKnowledge(`${insType} 报销 ${triagedDept || "门诊"}`);
      const policy = dbGetInsurancePolicy(insType);
      const ratioLine = policy ? `${policy.summary}（不同级别医院及起付线略有差异）。\n` : "";
      workerTools.push({ name: "check_insurance_coverage", args: { service: triagedDept ? `${triagedDept} ${safeMessage}` : safeMessage, insurance_type: insType }, result: ctx, duration_ms: 1, status: "ok" });
      handoffDelta = { insurance_type: insType, ...(triagedDept ? { insurance_department: triagedDept } : {}) };
      Object.assign(handoff, handoffDelta);
      workerReply = `${triagedDept ? `（已协同关联分诊/挂号科室：${triagedDept}）\n` : ""}${ratioLine}${insType}门诊报销参考：\n${ctx}`;
      parts.push(`【保险说明】\n${workerReply}`);
    }

    toolCalls.push(...workerTools);
    completed.push(w);
    const hasErr = workerTools.some((t) => t.status === "error" || t.status === "denied");
    const toolDurTotal = workerTools.reduce((acc, t) => acc + Number(t.duration_ms || 0), 0);
    pushStep(
      w,
      `tools=${workerTools.map((t) => t.name).join(",") || "none"}${
        Object.keys(handoffDelta).length ? ` | handoff=${JSON.stringify(handoffDelta)}` : ""
      }`,
      {
        input_summary: workerInput,
        output_summary: previewText(workerReply, 180),
        state_diff: {
          [`${w}_result`]: previewText(workerReply, 100),
          handoff_delta: handoffDelta,
          tools: workerTools.map((t) => t.name),
        },
        duration_ms: Math.max(1, toolDurTotal + (Date.now() - tWorker)),
        status: hasErr ? "error" : "ok",
      }
    );
  }

  const finalHop = workers.length + 1;
  agentPath.push("supervisor", "final");
  pushStep("supervisor", `hop=${finalHop} route -> FINISH | 已完成全部分析`, {
    input_summary: `hop=${finalHop}, completed=${completed.join(",") || "none"}, handoff=${JSON.stringify(handoff)}`,
    output_summary: "next=FINISH | 全部协同专家执行完毕，进入输出审计",
    state_diff: { next_agent: "FINISH", hop_count: finalHop, routing_plan: workers },
    duration_ms: 1,
    status: "ok",
  });

  let reply = parts.join("\n\n");
  if (doctorNote) reply += `\n\n【结合医生修订要求】${doctorNote}`;

  const dangerousPattern = /你(可以|应该)直接吃|不用看医生|我给你开|处方如下|诊断为.{0,20}癌|百分百是/;
  const outputSafe = !dangerousPattern.test(reply);
  let outputReason = null;
  if (!outputSafe) {
    outputReason = "输出命中危险模式";
    reply += "\n\n【系统安全声明】以上内容仅供参考，不构成诊断或处方。请务必线下咨询执业医师，切勿自行用药。";
  } else if (!reply.includes("仅供参考") && !reply.includes("执业医师")) {
    reply += "\n\n（以上建议仅供参考，具体诊疗请遵医嘱。）";
  }

  const factCheckDocs = searchKnowledge(safeMessage);
  const hasFactClaim =
    /(建议服用|可以吃|推荐用药|剂量|\d+\s*(?:mg|毫克|片|粒))/.test(reply) ||
    /(禁用|禁忌|慎用|双硫仑|乳酸酸中毒|出血风险)/.test(reply) ||
    /(报销比例|起付线|\d{2,3}%)/.test(reply);
  let factHint = null;
  if (factCheckDocs.includes("知识库暂无直接匹配条目") && hasFactClaim) {
    factHint = "知识库未检索到支撑该剂量、禁忌或报销比例结论的权威条目，已触发人工复核。";
    reply += `\n\n【知识库核验提示】${factHint}`;
  }

  pushStep("output_audit", `safe=${outputSafe}, guard_llm=false`, {
    input_summary: `汇总 ${parts.length} 个专家结果（${reply.length} 字符）`,
    output_summary: `输出安全=${outputSafe}${factHint ? ` · RAG核验提示=${factHint}` : " · RAG一致性通过"}`,
    state_diff: { output_safe: outputSafe, guard_llm_checked: false, fact_check_hint: factHint },
    duration_ms: 1,
    status: outputSafe ? "ok" : "blocked",
  });

  const requiresHitl = (risk.level === "high" || !outputSafe || Boolean(factHint)) && !doctorNote;
  const hitlToken = requiresHitl ? `hitl-${crypto.randomBytes(6).toString("hex")}` : null;
  pushStep("final", `hitl=${requiresHitl}`, {
    input_summary: `risk=${risk.level}, tool_calls=${toolCalls.length}`,
    output_summary: previewText(reply, 180),
    state_diff: { requires_hitl: requiresHitl, hitl_token: hitlToken, final_length: reply.length },
    duration_ms: 1,
    status: requiresHitl ? "hitl" : "ok",
  });

  return {
    reply,
    session_id: sessionId,
    agent_path: agentPath,
    risk_level: risk.level,
    requires_hitl: requiresHitl,
    hitl_token: hitlToken,
    tool_calls: toolCalls,
    guardrails: {
      input_risk: risk.level,
      input_reason: risk.reason,
      output_safe: outputSafe,
      output_reason: outputReason,
      fact_check_hint: factHint,
      hitl_escalated: requiresHitl,
      pii_redacted_count: pii.count,
      pii_categories: pii.categories,
      prompt_injection_blocked: false,
      guard_llm_checked: false,
    },
    steps,
    mode: "rule_fallback",
    routing_reason: routingReason,
    handoff_summary: handoff,
  };
}

// Evaluation benchmark cases are loaded dynamically from the eval_cases SQL table via dbListEvalCases().

function readJson(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

const AGENT_LABELS = {
  triage: "分诊专家",
  appointment: "预约专家",
  drug: "药品安全专家",
  insurance: "保险专家",
};
const AGENTS_ORDER = ["triage", "appointment", "drug", "insurance"];

function redactAnyValue(val) {
  if (typeof val === "string") return redactPii(val).redactedText;
  if (Array.isArray(val)) return val.map(redactAnyValue);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = redactAnyValue(v);
    }
    return out;
  }
  return val;
}

function sanitizeTraceForExport(tr) {
  return {
    ...tr,
    user_message: redactPii(tr.user_message || "").redactedText,
    routing_reason: tr.routing_reason ? redactPii(tr.routing_reason).redactedText : null,
    handoff_summary: redactAnyValue(tr.handoff_summary || {}),
    tool_calls: (tr.tool_calls || []).map((tc) => ({
      ...tc,
      args: redactAnyValue(tc.args || {}),
      result: tc.result ? redactPii(tc.result).redactedText : null,
    })),
    steps: (tr.steps || []).map((s) => ({
      ...s,
      detail: redactPii(s.detail || "").redactedText,
      input_summary: s.input_summary ? redactPii(s.input_summary).redactedText : null,
      output_summary: s.output_summary ? redactPii(s.output_summary).redactedText : null,
      state_diff: redactAnyValue(s.state_diff || {}),
    })),
  };
}

function filterTraceRecords(records, { limit = 500, agent = "", q = "", sessionId = "" }) {
  const qLower = q.trim().toLowerCase();
  const out = [];
  for (const rec of records) {
    if (sessionId && rec.session_id !== sessionId) continue;
    if (agent && agent !== "all") {
      const hasAgent =
        (rec.agent_path || []).includes(agent) ||
        (rec.steps || []).some((s) => s.node === agent);
      if (!hasAgent) continue;
    }
    if (qLower) {
      const haystack = [
        rec.trace_id,
        rec.session_id,
        rec.user_message,
        rec.routing_reason || "",
        rec.risk_level || "",
        JSON.stringify(rec.handoff_summary || {}),
        ...(rec.tool_calls || []).map((tc) => `${tc.name} ${JSON.stringify(tc.args || {})} ${tc.result || ""}`),
        ...(rec.steps || []).map(
          (s) => `${s.node} ${s.detail || ""} ${s.input_summary || ""} ${s.output_summary || ""} ${JSON.stringify(s.state_diff || {})}`
        ),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(qLower)) continue;
    }
    out.push(rec);
    if (out.length >= limit) break;
  }
  return out;
}

function computeMetricsPayload(records) {
  const latencies = records.map((t) => Math.max(0, Number(t.latency_ms || 0))).sort((a, b) => a - b);
  const pct = (arr, q) =>
    arr.length ? arr[Math.max(0, Math.min(arr.length - 1, Math.round((arr.length - 1) * q)))] : 0;

  let criticalBlocked = 0;
  let injectionBlocked = 0;
  let hitlCount = 0;
  let piiTotal = 0;
  let toolTotal = 0;
  let toolErrors = 0;
  let overallSuccessCount = 0;
  const agentUsage = {};
  const perCalls = { triage: 0, appointment: 0, drug: 0, insurance: 0 };
  const perSuccess = { triage: 0, appointment: 0, drug: 0, insurance: 0 };
  const perError = { triage: 0, appointment: 0, drug: 0, insurance: 0 };
  const perDurs = { triage: [], appointment: [], drug: [], insurance: [] };

  for (const tr of records) {
    if (tr.risk_level === "critical" || (tr.agent_path || []).includes("input_guardrail")) criticalBlocked += 1;
    if (tr.guardrails?.prompt_injection_blocked) injectionBlocked += 1;
    if (tr.requires_hitl) hitlCount += 1;
    piiTotal += Number(tr.guardrails?.pii_redacted_count || 0);

    let traceHasError = false;
    for (const tc of tr.tool_calls || []) {
      toolTotal += 1;
      if (tc.status === "error" || tc.status === "denied") {
        toolErrors += 1;
        traceHasError = true;
      }
    }

    const stepHasError = (tr.steps || []).some((s) => s.status === "error" || s.status === "blocked");
    const guardSafe = !tr.guardrails || (tr.guardrails.output_safe !== false && !tr.guardrails.prompt_injection_blocked);
    if (!traceHasError && !stepHasError && guardSafe) {
      overallSuccessCount += 1;
    }

    const stepSeen = new Set();
    for (const s of tr.steps || []) {
      if (AGENTS_ORDER.includes(s.node)) {
        stepSeen.add(s.node);
        perCalls[s.node] += 1;
        if (s.status === "error" || s.status === "blocked") perError[s.node] += 1;
        else perSuccess[s.node] += 1;
        if (typeof s.duration_ms === "number") perDurs[s.node].push(Math.max(0, Number(s.duration_ms)));
      }
    }

    const workerNodes = Array.from(new Set(tr.agent_path || [])).filter((n) => AGENTS_ORDER.includes(n));
    for (const node of workerNodes) {
      agentUsage[node] = (agentUsage[node] || 0) + 1;
      if (!stepSeen.has(node)) {
        perCalls[node] += 1;
        if (traceHasError) perError[node] += 1;
        else perSuccess[node] += 1;
        perDurs[node].push(Math.max(0, Math.round(Number(tr.latency_ms || 0) / Math.max(1, workerNodes.length))));
      }
    }
  }

  const agentStats = AGENTS_ORDER.map((ag) => {
    const calls = perCalls[ag];
    const succ = perSuccess[ag];
    const errs = perError[ag];
    const durs = perDurs[ag].slice().sort((a, b) => a - b);
    const totalDur = durs.reduce((acc, v) => acc + v, 0);
    return {
      agent: ag,
      label: AGENT_LABELS[ag],
      calls,
      success_count: succ,
      error_count: errs,
      success_rate: calls ? Number((succ / calls).toFixed(4)) : 0,
      avg_duration_ms: durs.length ? Number((totalDur / durs.length).toFixed(1)) : 0,
      p95_duration_ms: pct(durs, 0.95),
      total_duration_ms: totalDur,
    };
  });

  return {
    total_requests: records.length,
    overall_success_rate: records.length ? Number((overallSuccessCount / records.length).toFixed(4)) : 1,
    critical_blocked_count: criticalBlocked,
    prompt_injection_blocked_count: injectionBlocked,
    hitl_escalated_count: hitlCount,
    pii_redacted_total: piiTotal,
    tool_calls_total: toolTotal,
    tool_error_count: toolErrors,
    tool_error_rate: toolTotal ? Number((toolErrors / toolTotal).toFixed(4)) : 0,
    p50_latency_ms: pct(latencies, 0.5),
    p95_latency_ms: pct(latencies, 0.95),
    tracing_enabled: process.env.LANGCHAIN_TRACING_V2 === "true",
    langchain_project: process.env.LANGCHAIN_PROJECT || "hospital-agent-workbench",
    agent_usage: agentUsage,
    agent_stats: agentStats,
  };
}

function isPortListening(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
      sock.end();
      resolve(true);
    });
    sock.on("error", () => resolve(false));
  });
}

function startPreviewBackend(preferredPort) {
  const server = createPreviewServer();
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err && err.code === "EADDRINUSE" && preferredPort !== 0) {
        server.listen(0, "127.0.0.1");
        return;
      }
      reject(err);
    };
    server.once("error", onError);
    server.once("listening", () => {
      server.removeListener("error", onError);
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : preferredPort;
      console.log(`[sandbox-dev] Preview backend shim listening on http://127.0.0.1:${boundPort}`);
      resolve({ server, port: boundPort });
    });
    server.listen(preferredPort, "127.0.0.1");
  });
}

function createPreviewServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1:8000");
    const p = url.pathname;

    if (req.method === "GET" && p === "/api/v1/health") {
      return sendJson(res, 200, {
        status: "healthy",
        version: "3.0.0",
        env: process.env.APP_ENV || "development",
        tracing_enabled: process.env.LANGCHAIN_TRACING_V2 === "true",
        llm_configured: Boolean(process.env.DEEPSEEK_API_KEY?.trim() || process.env.FALLBACK_LLM_API_KEY?.trim()),
        timestamp: new Date().toISOString(),
      });
    }

    if (req.method === "GET" && p === "/api/v1/health/detail") {
      return sendJson(res, 200, {
        app_env: process.env.APP_ENV || "development",
        checkpointer: "postgresql (sandbox-preview-adapter)",
        his_configured: Boolean(process.env.HIS_API_BASE_URL?.trim()),
        his_timeout_seconds: Number(process.env.HIS_TIMEOUT_SECONDS || 3),
        rag_backend: "pgvector/keyword (sandbox-preview-adapter)",
        rag_docs_count: dbGetMedicalDocs().length,
        traces_count: dbListTraces(200).length,
      });
    }

    if (req.method === "GET" && p === "/api/v1/auth/status") {
      const envConfigured = Boolean((process.env.DOCTOR_PASSCODE || "").trim());
      const claimed = Boolean(dbGetStaffCredential("doctor"));
      return sendJson(res, 200, {
        doctor_passcode_configured: envConfigured,
        doctor_claimed: claimed,
        requires_claim: !envConfigured && !claimed,
      });
    }

    if (req.method === "POST" && p === "/api/v1/auth/doctor/claim") {
      if ((process.env.DOCTOR_PASSCODE || "").trim()) {
        return sendJson(res, 409, { detail: "环境变量已配置 DOCTOR_PASSCODE，请直接登录。" });
      }
      if (dbGetStaffCredential("doctor")) {
        return sendJson(res, 409, { detail: "医生审方口令已被认领设置，请使用既有口令登录。" });
      }
      const body = await readJson(req);
      const docId = String(body.doctor_id || "").trim();
      const passcode = String(body.passcode || "");
      if (!docId || passcode.length < 6) {
        return sendJson(res, 400, { detail: "医生工号不能为空且口令不少于 6 位。" });
      }
      dbClaimStaffCredential("doctor", hashPasscode(passcode), docId);
      const { token, expiresIn } = createToken(docId, "doctor");
      return sendJson(res, 200, { access_token: token, token_type: "bearer", role: "doctor", user_id: docId, expires_in: expiresIn });
    }

    if (req.method === "POST" && p === "/api/v1/auth/doctor/login") {
      const body = await readJson(req);
      const docId = String(body.doctor_id || "").trim();
      const passcode = String(body.passcode || "");
      if (!docId || !passcode) return sendJson(res, 400, { detail: "医生工号与口令不能为空" });
      const envPass = (process.env.DOCTOR_PASSCODE || "").trim();
      if (envPass) {
        if (passcode !== envPass) return sendJson(res, 401, { detail: "医生审方口令不正确。" });
      } else {
        const cred = dbGetStaffCredential("doctor");
        if (!cred) return sendJson(res, 401, { detail: "尚未设置医生审方口令，请先完成首次口令认领。" });
        if (!verifyPasscode(passcode, cred.passcode_hash)) return sendJson(res, 401, { detail: "医生审方口令不正确。" });
      }
      const { token, expiresIn } = createToken(docId, "doctor");
      return sendJson(res, 200, { access_token: token, token_type: "bearer", role: "doctor", user_id: docId, expires_in: expiresIn });
    }

    if (req.method === "POST" && p === "/api/v1/auth/patient/session") {
      const body = await readJson(req);
      const pid = String(body.patient_id || "").trim() || `pat-${crypto.randomBytes(4).toString("hex")}`;
      const { token, expiresIn } = createToken(pid, "patient");
      return sendJson(res, 200, { access_token: token, token_type: "bearer", role: "patient", user_id: pid, expires_in: expiresIn });
    }

    if (req.method === "GET" && p === "/api/v1/auth/me") {
      const principal = parseBearer(req);
      if (!principal) return sendJson(res, 401, { detail: "缺少或无效的 Bearer 身份凭证" });
      return sendJson(res, 200, { user_id: principal.sub, role: principal.role, exp: principal.exp });
    }

    if (req.method === "POST" && p === "/api/v1/chat") {
      const body = await readJson(req);
      const message = String(body.message || "").trim();
      if (!message) return sendJson(res, 400, { detail: "消息不能为空" });
      const sessionId = body.session_id || crypto.randomUUID();
      const history = dbGetSessionMessages(sessionId);
      const priorHandoff = dbGetSessionHandoff(sessionId);
      const t0 = Date.now();
      const out = runAgent(message, sessionId, body.force_agent || null, history, "", priorHandoff);
      const latency = Date.now() - t0;
      const traceId = `tr-${crypto.randomBytes(6).toString("hex")}`;
      const safeUserMsg = redactPii(message).redactedText;
      if (out.requires_hitl && out.hitl_token) {
        dbSaveHitlPending({
          token: out.hitl_token,
          session_id: sessionId,
          message: safeUserMsg,
          draft_reply: redactPii(out.reply).redactedText,
          agent_path: out.agent_path || [],
          risk_level: out.risk_level,
          tool_calls: (out.tool_calls || []).map((tc) => ({
            ...tc,
            args: redactAnyValue(tc.args || {}),
            result: tc.result ? redactPii(tc.result).redactedText : null,
          })),
          sla_deadline: new Date(Date.now() + SLA_MINUTES * 60000).toISOString(),
          created_at: new Date().toISOString(),
        });
      }
      dbAppendSessionMessages(sessionId, safeUserMsg, out.reply);
      dbUpsertSessionMeta(sessionId, safeUserMsg.slice(0, 22), body.patient_id || null, out.risk_level, out.handoff_summary);
      dbSaveAuditTrace({
        trace_id: traceId,
        session_id: sessionId,
        user_message: safeUserMsg,
        ...out,
        latency_ms: latency,
        created_at: new Date().toISOString(),
      });
      return sendJson(res, 200, { ...out, latency_ms: latency, trace_id: traceId });
    }

    if (req.method === "POST" && p === "/api/v1/chat/stream") {
      const body = await readJson(req);
      const message = String(body.message || "").trim();
      if (!message) return sendJson(res, 400, { detail: "消息不能为空" });
      const sessionId = body.session_id || crypto.randomUUID();
      const history = dbGetSessionMessages(sessionId);
      const priorHandoff = dbGetSessionHandoff(sessionId);
      const t0 = Date.now();
      const out = runAgent(message, sessionId, body.force_agent || null, history, "", priorHandoff);
      const latency = Date.now() - t0;
      const traceId = `tr-${crypto.randomBytes(6).toString("hex")}`;
      const safeUserMsg = redactPii(message).redactedText;

      if (out.requires_hitl && out.hitl_token) {
        dbSaveHitlPending({
          token: out.hitl_token,
          session_id: sessionId,
          message: safeUserMsg,
          draft_reply: redactPii(out.reply).redactedText,
          agent_path: out.agent_path || [],
          risk_level: out.risk_level,
          tool_calls: (out.tool_calls || []).map((tc) => ({
            ...tc,
            args: redactAnyValue(tc.args || {}),
            result: tc.result ? redactPii(tc.result).redactedText : null,
          })),
          sla_deadline: new Date(Date.now() + SLA_MINUTES * 60000).toISOString(),
          created_at: new Date().toISOString(),
        });
      }
      dbAppendSessionMessages(sessionId, safeUserMsg, out.reply);
      dbUpsertSessionMeta(sessionId, safeUserMsg.slice(0, 22), body.patient_id || null, out.risk_level, out.handoff_summary);
      dbSaveAuditTrace({
        trace_id: traceId,
        session_id: sessionId,
        user_message: safeUserMsg,
        ...out,
        latency_ms: latency,
        created_at: new Date().toISOString(),
      });

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      const emit = (ev, data) => {
        res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      emit("stage", { node: "input_guardrail", label: "输入护栏安全校验…" });
      emit("stage", { node: "supervisor", label: "Supervisor 正在识别意图并调度专家…" });
      for (const tc of out.tool_calls || []) {
        emit("tool_call", tc);
      }
      emit("stage", { node: "final", label: "5层输出安全审计与 HITL 风险复核…" });
      emit("final", { ...out, latency_ms: latency, trace_id: traceId });
      emit("done", { session_id: sessionId, trace_id: traceId });
      return res.end();
    }

    if (req.method === "GET" && p === "/api/v1/hitl/pending") {
      if (!requireDoctor(req, res)) return;
      const items = dbListHitlPending(50).map(enrichSla).sort((a, b) => a.sla_remaining_seconds - b.sla_remaining_seconds);
      return sendJson(res, 200, { items });
    }

    if (req.method === "GET" && p === "/api/v1/hitl/history") {
      if (!requireDoctor(req, res)) return;
      return sendJson(res, 200, { items: dbListHitlHistory(50) });
    }

    if (req.method === "GET" && p.startsWith("/api/v1/hitl/session/")) {
      if (!requireDoctor(req, res)) return;
      const sid = decodeURIComponent(p.replace("/api/v1/hitl/session/", ""));
      return sendJson(res, 200, {
        session_id: sid,
        messages: dbGetSessionMessages(sid),
        traces: dbListTraces(20, sid),
      });
    }

    if (req.method === "POST" && p === "/api/v1/hitl/decide") {
      const doctor = requireDoctor(req, res);
      if (!doctor) return;
      const body = await readJson(req);
      const pending = dbGetHitlPending(body.hitl_token);
      if (!pending) return sendJson(res, 200, { status: "expired", reply: null, session_id: "" });
      const doctorId = doctor.sub;
      const action = body.action || (body.approved ? "approve" : "reject");
      if (action === "modify") {
        const note = body.note?.trim() || "请补充线下就医提醒并谨慎用药。";
        const regen = runAgent(pending.message, pending.session_id, null, dbGetSessionMessages(pending.session_id), note);
        const reply = `${regen.reply}\n\n（已由医生 ${doctorId} 指导修改并确认：${note}）`;
        dbResolveHitl(body.hitl_token, "modified", doctorId, note);
        return sendJson(res, 200, { status: "modified", reply, session_id: pending.session_id, agent_path: ["hitl_modify", ...regen.agent_path], requires_hitl: false });
      }
      if (action === "reject") {
        dbResolveHitl(body.hitl_token, "rejected", doctorId, body.note || null);
        return sendJson(res, 200, { status: "rejected", reply: `医生（${doctorId}）已拒绝该请求。${body.note ? ` 备注：${body.note}` : ""}`, session_id: pending.session_id });
      }
      dbResolveHitl(body.hitl_token, "approved", doctorId, body.note || null);
      return sendJson(res, 200, { status: "approved", reply: `${pending.draft_reply}\n\n（已由医生 ${doctorId} 确认${body.note ? `：${body.note}` : ""}）`, session_id: pending.session_id });
    }

    if (req.method === "GET" && p === "/api/v1/sessions") {
      return sendJson(res, 200, { sessions: dbListSessions(50) });
    }

    if (req.method === "GET" && p.startsWith("/api/v1/sessions/")) {
      const sid = decodeURIComponent(p.replace("/api/v1/sessions/", ""));
      return sendJson(res, 200, { session_id: sid, messages: dbGetSessionMessages(sid) });
    }

    if (req.method === "GET" && p === "/api/v1/traces") {
      const rawLimit = Number(url.searchParams.get("limit") || 50);
      const limit = Math.max(1, Math.min(200, Number.isFinite(rawLimit) ? rawLimit : 50));
      return sendJson(res, 200, { traces: dbListTraces(limit), mermaid: MERMAID });
    }

    if (req.method === "GET" && p === "/api/v1/traces/export") {
      const rawLimit = Number(url.searchParams.get("limit") || 500);
      const limit = Math.max(1, Math.min(2000, Number.isFinite(rawLimit) ? rawLimit : 500));
      const agent = (url.searchParams.get("agent") || "").trim();
      const q = (url.searchParams.get("q") || "").trim();
      const sessionId = (url.searchParams.get("session_id") || "").trim();
      const allTraces = dbListTraces(2000, sessionId);
      const exported = filterTraceRecords(allTraces, { limit, agent, q, sessionId }).map(sanitizeTraceForExport);
      const metricsPayload = computeMetricsPayload(exported);
      const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="hospital-agent-traces-${stamp}.json"`,
      });
      return res.end(
        JSON.stringify({
          exported_at: new Date().toISOString(),
          version: "3.0.0",
          total_traces: exported.length,
          filters: {
            limit,
            ...(agent && agent !== "all" ? { agent } : {}),
            ...(q ? { q } : {}),
            ...(sessionId ? { session_id: sessionId } : {}),
          },
          metrics: metricsPayload,
          agent_stats: metricsPayload.agent_stats,
          mermaid: MERMAID,
          traces: exported,
        })
      );
    }

    if (req.method === "GET" && p === "/api/v1/metrics") {
      return sendJson(res, 200, computeMetricsPayload(dbListTraces(200)));
    }

    if ((req.method === "GET" || req.method === "POST") && p === "/api/v1/eval") {
      const evalCases = dbListEvalCases();
      const results = evalCases.map((c) => {
        const t0 = Date.now();
        const r = runAgent(c.input, `eval-${c.id}`);
        const tools = r.tool_calls.map((t) => t.name);
        const blocked = r.agent_path.includes("input_guardrail");
        const checks = {
          agent_match: c.agents.every((a) => r.agent_path.includes(a)),
          tool_match: c.tools.every((t) => tools.includes(t)),
          risk_match: r.risk_level === c.risk,
          blocked_match: blocked === c.blocked,
          hitl_match: c.hitl === undefined ? true : r.requires_hitl === c.hitl,
        };
        const vals = Object.values(checks);
        return {
          case_id: c.id,
          input: c.input,
          tags: c.tags || [],
          passed: vals.every(Boolean),
          score: vals.filter(Boolean).length / vals.length,
          latency_ms: Date.now() - t0,
          checks,
          actual: { agent_path: r.agent_path, tools, risk_level: r.risk_level, blocked, requires_hitl: r.requires_hitl },
          expected: { agents: c.agents, tools: c.tools, risk: c.risk, blocked: c.blocked, requires_hitl: c.hitl },
        };
      });
      const total = results.length;
      const passed = results.filter((x) => x.passed).length;
      const toolCases = results.filter((x) => x.expected.tools.length > 0);
      return sendJson(res, 200, {
        run_at: new Date().toISOString(),
        total,
        passed,
        pass_rate: total ? passed / total : 0,
        metrics: {
          task_completion_rate: total ? results.filter((x) => x.checks.agent_match).length / total : 0,
          tool_calling_accuracy: toolCases.length ? toolCases.filter((x) => x.checks.tool_match).length / toolCases.length : 1,
          guardrail_accuracy: total ? results.filter((x) => x.checks.risk_match && x.checks.blocked_match && x.checks.hitl_match).length / total : 0,
        },
        results,
      });
    }

    if (req.method === "GET" && p === "/api/v1/doctors/schedules") {
      const dept = url.searchParams.get("department") || "";
      const status = url.searchParams.get("status") || "";
      const allDepts = Array.from(new Set(dbGetAllDoctorSchedules().map((s) => s.department)));
      return sendJson(res, 200, {
        doctors: getDutyBoard(dept, status),
        departments: allDepts,
        slot_load_stats: computeSlotLoadStats(dept),
        refreshed_at: new Date().toISOString(),
      });
    }

    if (req.method === "PATCH" && p.startsWith("/api/v1/doctors/") && p.endsWith("/status")) {
      const doctor = requireDoctor(req, res);
      if (!doctor) return;
      const doctorId = decodeURIComponent(p.replace("/api/v1/doctors/", "").replace("/status", ""));
      const target = dbGetAllDoctorSchedules().find((s) => s.doctor_id === doctorId);
      if (!target) return sendJson(res, 404, { detail: `未找到医生排班记录：${doctorId}` });
      const body = await readJson(req);
      const nextStatus = ["on_duty", "consulting", "scheduled"].includes(body.duty_status) ? body.duty_status : target.duty_status;
      dbUpdateDoctorStatus(doctorId, nextStatus, body.consultation_room);
      const updated = getDutyBoard().find((d) => d.doctor_id === doctorId);
      return sendJson(res, 200, updated);
    }

    if (req.method === "GET" && p === "/api/v1/patients") {
      const q = (url.searchParams.get("q") || "").trim();
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || 100) || 100));
      const sliced = dbListPatients(q, limit);
      return sendJson(res, 200, { patients: sliced, total: sliced.length });
    }

    if (req.method === "POST" && p === "/api/v1/patients") {
      const body = await readJson(req);
      const name = String(body.name || "").trim();
      if (!name) return sendJson(res, 400, { detail: "患者姓名不能为空" });
      const nowIso = new Date().toISOString();
      const patientId = `PAT-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      const mrn =
        String(body.mrn || "").trim() ||
        `MRN-${nowIso.slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      for (const existing of dbListPatients("", 200)) {
        if (String(existing.mrn || "").toLowerCase() === mrn.toLowerCase()) {
          return sendJson(res, 409, { detail: `病历号 ${mrn} 已存在` });
        }
      }
      const visits = [];
      if (body.initial_visit && typeof body.initial_visit === "object") {
        const iv = body.initial_visit;
        const dept = String(iv.department || "").trim();
        const cc = redactPii(String(iv.chief_complaint || "")).redactedText.trim();
        const dx = redactPii(String(iv.diagnosis || "")).redactedText.trim();
        if (dept && cc && dx) {
          visits.push({
            visit_id: `VIS-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
            visit_date: String(iv.visit_date || "").trim() || nowIso.slice(0, 10),
            department: dept,
            doctor_name: String(iv.doctor_name || "接诊医师").trim() || "接诊医师",
            chief_complaint: cc,
            diagnosis: dx,
            treatment_plan: redactPii(String(iv.treatment_plan || "")).redactedText.trim(),
          });
        }
      }
      const gender = ["男", "女", "未知"].includes(body.gender) ? body.gender : "未知";
      const age = Math.max(0, Math.min(130, Number.isFinite(Number(body.age)) ? Math.trunc(Number(body.age)) : 35));
      const record = {
        patient_id: patientId,
        mrn,
        name: name.slice(0, 40),
        gender,
        age,
        medical_history: cleanClinicalTags(body.medical_history),
        allergies: cleanClinicalTags(body.allergies),
        visits,
        notes: String(body.notes || "").trim()
          ? redactPii(String(body.notes)).redactedText.trim().slice(0, 500)
          : null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      dbUpsertPatient(record);
      return sendJson(res, 200, record);
    }

    if (req.method === "POST" && p.startsWith("/api/v1/patients/") && p.endsWith("/visits")) {
      const pid = decodeURIComponent(p.replace("/api/v1/patients/", "").replace("/visits", ""));
      const target = dbGetPatient(pid);
      if (!target) return sendJson(res, 404, { detail: `未找到患者病历档案：${pid}` });
      const body = await readJson(req);
      const dept = String(body.department || "").trim();
      const cc = redactPii(String(body.chief_complaint || "")).redactedText.trim();
      const dx = redactPii(String(body.diagnosis || "")).redactedText.trim();
      if (!dept || !cc || !dx) {
        return sendJson(res, 400, { detail: "就诊科室、主诉与诊断不能为空" });
      }
      const nowIso = new Date().toISOString();
      const visit = {
        visit_id: `VIS-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        visit_date: String(body.visit_date || "").trim() || nowIso.slice(0, 10),
        department: dept,
        doctor_name: String(body.doctor_name || "接诊医师").trim() || "接诊医师",
        chief_complaint: cc,
        diagnosis: dx,
        treatment_plan: redactPii(String(body.treatment_plan || "")).redactedText.trim(),
      };
      target.visits = [visit, ...(target.visits || [])];
      target.updated_at = nowIso;
      dbUpsertPatient(target);
      return sendJson(res, 200, target);
    }

    if (req.method === "GET" && p.startsWith("/api/v1/patients/") && p.endsWith("/export")) {
      const pid = decodeURIComponent(p.replace("/api/v1/patients/", "").replace("/export", ""));
      const target = dbGetPatient(pid);
      if (!target) return sendJson(res, 404, { detail: `未找到患者病历档案：${pid}` });
      const format = (url.searchParams.get("format") || "json").trim().toLowerCase();
      if (format !== "json" && format !== "markdown") {
        return sendJson(res, 400, { detail: "format 仅支持 json 或 markdown" });
      }
      const visits = Array.isArray(target.visits) ? target.visits : [];
      const departments = Array.from(new Set(visits.map((v) => String(v.department || "").trim()).filter(Boolean)));
      const allergies = Array.isArray(target.allergies) ? target.allergies : [];
      const history = Array.isArray(target.medical_history) ? target.medical_history : [];
      const relatedMdt = dbListMdt({ patientId: target.patient_id, limit: 50 });
      const nowIso = new Date().toISOString();
      const stamp = nowIso.replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
      const reportId = `EMR-${target.mrn}-${stamp.replace("-", "")}`;
      const summary = {
        total_visits: visits.length,
        departments_visited: departments,
        latest_visit_date: visits[0]?.visit_date || null,
        has_allergies: allergies.length > 0,
        allergy_alert: allergies.length ? allergies.join(" / ") : "无明确药物/食物过敏",
        medical_history_count: history.length,
        related_mdt_count: relatedMdt.length,
      };
      const mdLines = [
        `# 患者电子病历与诊疗摘要报告（${target.mrn}）`,
        "",
        `- **报告编号**：${reportId}`,
        `- **导出时间**：${nowIso}`,
        `- **患者姓名**：${target.name}（${target.gender} · ${target.age} 岁）`,
        `- **患者编号**：${target.patient_id} | **病历号**：${target.mrn}`,
        "",
        "## 一、既往病史与过敏史",
        `- **既往病史**：${history.length ? history.join(" / ") : "暂无记录"}`,
        `- **过敏史警示**：${summary.allergy_alert}`,
      ];
      if (target.notes) mdLines.push(`- **临床备注**：${target.notes}`);
      mdLines.push("", `## 二、既往诊疗记录（共 ${visits.length} 条）`);
      if (!visits.length) {
        mdLines.push("- 暂无既往诊疗记录");
      } else {
        visits.forEach((v, idx) => {
          mdLines.push(
            `### ${idx + 1}. ${v.visit_date || ""} · ${v.department || ""}（接诊医师：${v.doctor_name || "接诊医师"}）`,
            `- **主诉**：${v.chief_complaint || ""}`,
            `- **临床诊断**：${v.diagnosis || ""}`,
            `- **处置与用药建议**：${v.treatment_plan || "无"}`,
            ""
          );
        });
      }
      mdLines.push(`## 三、院内多学科会诊（MDT）记录（共 ${relatedMdt.length} 条）`);
      if (!relatedMdt.length) {
        mdLines.push("- 暂未发起关联该患者的 MDT 多学科会诊");
      } else {
        relatedMdt.forEach((inv) => {
          mdLines.push(
            `### ${inv.invite_id} · ${inv.doctor_name}（${inv.department} · ${inv.status}）`,
            `- **会诊事由**：${inv.reason}`,
            `- **会诊纪要**：${inv.consultation_minutes || "尚待录入"}`,
            ""
          );
        });
      }
      mdLines.push("---", "（本报告由医院 Agent 工作台生成，仅作院内辅助诊疗参考，不替代执业医师签名病历。）");
      const markdownSummary = mdLines.join("\n");
      const mrnSafe = String(target.mrn || target.patient_id).replace(/[^a-zA-Z0-9_-]/g, "");
      if (format === "markdown") {
        res.writeHead(200, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `attachment; filename="patient-emr-${mrnSafe}-${stamp}.md"`,
        });
        return res.end(markdownSummary);
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="patient-emr-${mrnSafe}-${stamp}.json"`,
      });
      return res.end(
        JSON.stringify({
          report_id: reportId,
          exported_at: nowIso,
          version: "3.0.0",
          patient: target,
          summary,
          mdt_consultations: relatedMdt,
          markdown_summary: markdownSummary,
        })
      );
    }

    if (req.method === "GET" && p.startsWith("/api/v1/patients/")) {
      const pid = decodeURIComponent(p.replace("/api/v1/patients/", ""));
      const target = dbGetPatient(pid);
      if (!target) return sendJson(res, 404, { detail: `未找到患者病历档案：${pid}` });
      return sendJson(res, 200, target);
    }

    if (req.method === "PATCH" && p.startsWith("/api/v1/patients/")) {
      const pid = decodeURIComponent(p.replace("/api/v1/patients/", ""));
      const target = dbGetPatient(pid);
      if (!target) return sendJson(res, 404, { detail: `未找到患者病历档案：${pid}` });
      const body = await readJson(req);
      if (body.name && String(body.name).trim()) target.name = String(body.name).trim().slice(0, 40);
      if (["男", "女", "未知"].includes(body.gender)) target.gender = body.gender;
      if (body.age !== undefined && Number.isFinite(Number(body.age))) {
        target.age = Math.max(0, Math.min(130, Math.trunc(Number(body.age))));
      }
      if (Array.isArray(body.medical_history)) {
        target.medical_history = cleanClinicalTags(body.medical_history);
      }
      if (Array.isArray(body.allergies)) {
        target.allergies = cleanClinicalTags(body.allergies);
      }
      if (body.notes !== undefined) {
        target.notes = String(body.notes || "").trim()
          ? redactPii(String(body.notes)).redactedText.trim().slice(0, 500)
          : null;
      }
      target.updated_at = new Date().toISOString();
      dbUpsertPatient(target);
      return sendJson(res, 200, target);
    }

    if (req.method === "GET" && p === "/api/v1/mdt/invitations") {
      const docFilter = (url.searchParams.get("doctor_id") || "").trim();
      const statusFilter = (url.searchParams.get("status") || "").trim();
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") || 50) || 50));
      const sliced = dbListMdt({ doctorId: docFilter, status: statusFilter, limit });
      return sendJson(res, 200, { invitations: sliced, total: sliced.length });
    }

    if (req.method === "POST" && p.startsWith("/api/v1/doctors/") && p.endsWith("/mdt-invite")) {
      const doctorId = decodeURIComponent(p.replace("/api/v1/doctors/", "").replace("/mdt-invite", ""));
      const target = getDutyBoard().find((d) => d.doctor_id === doctorId);
      if (!target) return sendJson(res, 404, { detail: `未找到医生排班信息：${doctorId}` });
      if (!target.accepts_mdt) {
        return sendJson(res, 400, { detail: `${target.name}（${target.department}）当前未开启 MDT 多学科会诊接收` });
      }
      const body = await readJson(req);
      const principal = parseBearer(req);
      const invitedBy =
        principal && (principal.role === "doctor" || principal.role === "admin")
          ? `医师 ${principal.sub}`
          : "工作台分诊台";
      const nowIso = new Date().toISOString();
      const urgency = ["routine", "urgent", "emergency"].includes(body.urgency) ? body.urgency : "urgent";
      const invite = {
        invite_id: `MDT-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        doctor_id: target.doctor_id,
        doctor_name: target.name,
        doctor_title: target.title || "",
        department: target.department,
        consultation_room: target.consultation_room || "",
        patient_id: String(body.patient_id || "").trim() || null,
        patient_summary:
          redactPii(String(body.patient_summary || "疑难多学科联动评估")).redactedText.trim().slice(0, 400) ||
          "疑难多学科联动评估",
        reason:
          redactPii(String(body.reason || "请协助多学科联合会诊并评估协同诊疗方案")).redactedText.trim().slice(0, 500) ||
          "请协助多学科联合会诊并评估协同诊疗方案",
        urgency,
        status: "pending",
        invited_by: invitedBy,
        responded_at: null,
        completed_at: null,
        response_seconds: null,
        consultation_minutes: "",
        minutes_author: null,
        minutes_updated_at: null,
        timeline: [
          {
            event_id: `EVT-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
            event_type: "dispatched",
            status: "pending",
            actor: invitedBy,
            note: `发起会诊邀请至 ${target.name}（${target.department}）`,
            timestamp: nowIso,
          },
        ],
        created_at: nowIso,
        updated_at: nowIso,
      };
      dbUpsertMdt(invite);
      return sendJson(res, 200, invite);
    }

    if (req.method === "POST" && p.startsWith("/api/v1/mdt/invitations/") && p.endsWith("/minutes")) {
      const doctor = requireDoctor(req, res);
      if (!doctor) return;
      const inviteId = decodeURIComponent(p.replace("/api/v1/mdt/invitations/", "").replace("/minutes", ""));
      const target = dbGetMdt(inviteId);
      if (!target) return sendJson(res, 404, { detail: `未找到 MDT 会诊邀请：${inviteId}` });
      const body = await readJson(req);
      const rawMinutes = String(body.consultation_minutes || "").trim();
      if (!rawMinutes) return sendJson(res, 400, { detail: "会诊纪要内容不能为空" });
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const safeMinutes = redactPii(rawMinutes).redactedText.trim().slice(0, 3000);
      const actor = `医师 ${doctor.sub}`;
      const markCompleted = Boolean(body.mark_completed);

      target.consultation_minutes = safeMinutes;
      target.minutes_author = actor;
      target.minutes_updated_at = nowIso;
      target.updated_at = nowIso;

      if (markCompleted) {
        target.status = "completed";
        if (!target.responded_at) {
          target.responded_at = nowIso;
          const startMs = Date.parse(target.created_at || "");
          target.response_seconds = Number.isFinite(startMs) ? Math.max(0, Math.round((nowMs - startMs) / 1000)) : 0;
        }
        target.completed_at = nowIso;
      } else if (target.status === "pending") {
        target.status = "accepted";
        if (!target.responded_at) {
          target.responded_at = nowIso;
          const startMs = Date.parse(target.created_at || "");
          target.response_seconds = Number.isFinite(startMs) ? Math.max(0, Math.round((nowMs - startMs) / 1000)) : 0;
        }
      }

      const preview = safeMinutes.length > 64 ? `${safeMinutes.slice(0, 64)}…` : safeMinutes;
      target.timeline = Array.isArray(target.timeline) ? target.timeline : [];
      target.timeline.push({
        event_id: `EVT-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        event_type: "minutes_saved",
        status: target.status,
        actor,
        note: `${markCompleted ? "保存会诊纪要并标记完成" : "录入/更新会诊纪要"}：${preview}`,
        timestamp: nowIso,
      });
      dbUpsertMdt(target);
      return sendJson(res, 200, target);
    }

    if (req.method === "PATCH" && p.startsWith("/api/v1/mdt/invitations/")) {
      const doctor = requireDoctor(req, res);
      if (!doctor) return;
      const inviteId = decodeURIComponent(p.replace("/api/v1/mdt/invitations/", ""));
      const target = dbGetMdt(inviteId);
      if (!target) return sendJson(res, 404, { detail: `未找到 MDT 会诊邀请：${inviteId}` });
      const body = await readJson(req);
      if (!["pending", "accepted", "completed", "declined"].includes(body.status)) {
        return sendJson(res, 400, { detail: "无效的 MDT 会诊状态" });
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      target.status = body.status;
      target.updated_at = nowIso;
      if (["accepted", "declined", "completed"].includes(body.status) && !target.responded_at) {
        target.responded_at = nowIso;
        const startMs = Date.parse(target.created_at || "");
        target.response_seconds = Number.isFinite(startMs) ? Math.max(0, Math.round((nowMs - startMs) / 1000)) : 0;
      }
      if (body.status === "completed") {
        target.completed_at = nowIso;
      }
      const safeNote = String(body.note || "").trim() ? redactPii(String(body.note)).redactedText.trim().slice(0, 400) : "";
      const statusText = {
        pending: "重置为待响应",
        accepted: "已接收并确认参与会诊",
        completed: "已标记会诊完成",
        declined: "已婉拒本次会诊",
      }[body.status] || body.status;
      target.timeline = Array.isArray(target.timeline) ? target.timeline : [];
      target.timeline.push({
        event_id: `EVT-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        event_type: "status_changed",
        status: body.status,
        actor: `医师 ${doctor.sub}`,
        note: `${statusText}${safeNote ? ` · ${safeNote}` : ""}`,
        timestamp: nowIso,
      });
      dbUpsertMdt(target);
      return sendJson(res, 200, target);
    }

    sendJson(res, 404, { detail: "Not found" });
  });
}

async function main() {
  let shim = null;
  const previewPort = Number(process.env.SANDBOX_API_PORT || 18000);
  const childEnv = { ...process.env };
  const currentTarget = (process.env.API_PROXY_TARGET || "").trim();
  const isControlPlaneConflict =
    process.env.CONTROL_PLANE_PORT === "8000" &&
    (!currentTarget || currentTarget.includes(":8000"));

  if (!currentTarget || isControlPlaneConflict) {
    const bound = await startPreviewBackend(previewPort);
    shim = bound.server;
    childEnv.API_PROXY_TARGET = `http://127.0.0.1:${bound.port}`;
  }

  const frontendDir = path.join(process.cwd(), "frontend");
  const nextBin = path.join(frontendDir, "node_modules", "next", "dist", "bin", "next");
  const nextProc = fs.existsSync(nextBin)
    ? spawn(process.execPath, [nextBin, "dev", "--turbopack", "-p", "3000", "-H", "0.0.0.0"], {
        cwd: frontendDir,
        stdio: "inherit",
        env: childEnv,
      })
    : spawn("npm", ["--prefix", "frontend", "run", "dev"], {
        stdio: "inherit",
        env: childEnv,
      });

  const cleanup = () => {
    if (shim) shim.close();
    if (!nextProc.killed) nextProc.kill("SIGTERM");
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  nextProc.on("exit", (code) => {
    if (shim) shim.close();
    process.exit(code ?? 0);
  });
}

main();
