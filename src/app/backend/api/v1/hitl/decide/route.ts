import { NextRequest, NextResponse } from "next/server";
import type { HITLDecision } from "@/lib/types";
import { hitlStore } from "@/lib/server/stores";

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

    const approved = Boolean(decision.approved);
    hitlStore.resolve(token, {
      approved,
      doctor_id: doctorId,
      note: decision.note ?? null,
    });

    if (!approved) {
      return NextResponse.json({
        status: "rejected",
        reply:
          `医生（${doctorId}）已拒绝该请求。` +
          (decision.note ? ` 备注：${decision.note}` : ""),
        session_id: pending.session_id,
      });
    }

    return NextResponse.json({
      status: "approved",
      reply:
        pending.draft_reply +
        `\n\n（已由医生 ${doctorId} 确认` +
        (decision.note ? `：${decision.note}` : "") +
        "）",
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
