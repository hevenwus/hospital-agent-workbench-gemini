import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import type { ChatRequest } from "@/lib/types";
import { runHospitalAgent } from "@/lib/server/supervisor";
import { hitlStore, sessionStore, traceStore } from "@/lib/server/stores";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as Partial<ChatRequest>;
    const message = (body.message ?? "").trim();
    const maxLen = Number(process.env.MAX_MESSAGE_LENGTH || "2000") || 2000;

    if (!message) {
      return NextResponse.json({ detail: "消息不能为空" }, { status: 400 });
    }
    if (message.length > maxLen) {
      return NextResponse.json({ detail: "消息过长" }, { status: 400 });
    }

    const sessionId = body.session_id?.trim() || crypto.randomUUID();
    const history = sessionStore.getMessages(sessionId);
    const t0 = Date.now();

    const result = await runHospitalAgent({
      message,
      sessionId,
      forceAgent: body.force_agent ?? null,
      history,
    });

    const latencyMs = Date.now() - t0;
    const traceId = `tr-${crypto.randomBytes(6).toString("hex")}`;

    if (result.requires_hitl && result.hitl_token) {
      hitlStore.savePending({
        token: result.hitl_token,
        sessionId,
        message,
        draftReply: result.reply,
        agentPath: result.agent_path,
        riskLevel: result.risk_level,
      });
    }

    sessionStore.appendMessages(sessionId, [
      { type: "human", content: message },
      { type: "ai", content: result.reply },
    ]);

    traceStore.add({
      trace_id: traceId,
      session_id: sessionId,
      user_message: message,
      agent_path: result.agent_path,
      risk_level: result.risk_level,
      requires_hitl: result.requires_hitl,
      tool_calls: result.tool_calls,
      guardrails: result.guardrails,
      steps: result.steps,
      latency_ms: latencyMs,
      mode: result.mode,
      created_at: new Date().toISOString(),
    });

    return NextResponse.json({
      reply: result.reply,
      session_id: sessionId,
      agent_path: result.agent_path,
      risk_level: result.risk_level,
      requires_hitl: result.requires_hitl,
      hitl_token: result.hitl_token,
      tool_calls: result.tool_calls,
      latency_ms: latencyMs,
      guardrails: result.guardrails,
      trace_id: traceId,
    });
  } catch (err) {
    console.error("Chat API error:", err);
    return NextResponse.json(
      { detail: "内部服务错误，请稍后重试。" },
      { status: 500 }
    );
  }
}
