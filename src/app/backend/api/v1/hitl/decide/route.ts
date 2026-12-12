import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import type { HITLDecision } from "@/lib/types";
import { hitlStore, sessionStore, traceStore } from "@/lib/server/stores";
import { runHospitalAgent } from "@/lib/server/supervisor";

export async function POST(req: NextRequest) {
  try {
    const decision = (await req.json()) as Partial<HITLDecision>;
    const token = decision.hitl_token?.trim();
    const doctorId = decision.doctor_id?.trim();

    if (!token || !doctorId) {
      return NextResponse.json(
        { detail: "hitl_token 和 doctor_id 不能为空" },
        { status: 400 }
      );
    }

    const pending = hitlStore.popPending(token);
    if (!pending) {
      return NextResponse.json({
        status: "expired",
        reply: null,
        session_id: "",
      });
    }

    const action =
      decision.action || (decision.approved ? "approve" : "reject");

    if (action === "modify") {
      const modNote = decision.note?.trim() || "请补充线下就医提醒并谨慎用药。";
      const t0 = Date.now();
      const history = sessionStore.getMessages(pending.session_id);
      const regenerated = await runHospitalAgent({
        message: pending.message,
        sessionId: pending.session_id,
        history,
        doctorRevisionNote: modNote,
      });

      const finalReply =
        regenerated.reply +
        `\n\n（已由医生 ${doctorId} 指导修改并确认：${modNote}）`;

      hitlStore.resolve(token, {
        status: "modified",
        doctor_id: doctorId,
        note: modNote,
      });
      sessionStore.updateLastAiMessage(pending.session_id, finalReply);

      traceStore.add({
        trace_id: `tr-${crypto.randomBytes(6).toString("hex")}`,
        session_id: pending.session_id,
        user_message: `[HITL Modify] ${pending.message}`,
        agent_path: ["hitl_modify", ...regenerated.agent_path],
        risk_level: regenerated.risk_level,
        requires_hitl: false,
        tool_calls: regenerated.tool_calls,
        guardrails: regenerated.guardrails,
        steps: regenerated.steps,
        latency_ms: Date.now() - t0,
        mode: regenerated.mode,
        created_at: new Date().toISOString(),
      });

      return NextResponse.json({
        status: "modified",
        reply: finalReply,
        session_id: pending.session_id,
        agent_path: ["hitl_modify", ...regenerated.agent_path],
        requires_hitl: false,
      });
    }

    if (action === "reject" || !decision.approved) {
      const rejectReply =
        `医生（${doctorId}）已拒绝该请求。` +
        (decision.note ? ` 备注：${decision.note}` : "");
      hitlStore.resolve(token, {
        status: "rejected",
        doctor_id: doctorId,
        note: decision.note ?? null,
      });
      sessionStore.updateLastAiMessage(pending.session_id, rejectReply);

      return NextResponse.json({
        status: "rejected",
        reply: rejectReply,
        session_id: pending.session_id,
      });
    }

    const approvedReply =
      pending.draft_reply +
      `\n\n（已由医生 ${doctorId} 确认` +
      (decision.note ? `：${decision.note}` : "") +
      "）";
    hitlStore.resolve(token, {
      status: "approved",
      doctor_id: doctorId,
      note: decision.note ?? null,
    });
    sessionStore.updateLastAiMessage(pending.session_id, approvedReply);

    return NextResponse.json({
      status: "approved",
      reply: approvedReply,
      session_id: pending.session_id,
    });
  } catch (err) {
    console.error("HITL API error:", err);
    return NextResponse.json(
      { detail: "审批处理失败，请稍后重试。" },
      { status: 500 }
    );
  }
}
