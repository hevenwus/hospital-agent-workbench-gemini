import { NextResponse } from "next/server";
import { getKnowledgeStore } from "@/lib/server/rag";
import { sessionStore, traceStore } from "@/lib/server/stores";

export async function GET() {
  const dbConfigured = Boolean(process.env.DATABASE_URL?.trim());
  const ragStore = getKnowledgeStore();
  return NextResponse.json({
    app_env: process.env.APP_ENV || "development",
    checkpointer: "memory",
    database_url_set: dbConfigured,
    use_postgres_checkpointer: false,
    use_pgvector_rag: false,
    postgres: {
      configured: dbConfigured,
      ok: false,
      error: "In-memory store active in Node.js runtime",
    },
    rag_backend: "keyword",
    rag_docs_count: ragStore.getDocCount(),
    llm_configured: Boolean(process.env.DEEPSEEK_API_KEY?.trim()),
    active_sessions: sessionStore.listSessionIds().length,
    traces_count: traceStore.list(50).length,
  });
}
