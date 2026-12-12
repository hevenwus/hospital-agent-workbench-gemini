import { NextRequest, NextResponse } from "next/server";
import { sessionStore } from "@/lib/server/stores";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ sessionId: string }> }
) {
  const { sessionId } = await context.params;
  const messages = sessionStore.getMessages(sessionId);
  return NextResponse.json({
    session_id: sessionId,
    messages,
  });
}
