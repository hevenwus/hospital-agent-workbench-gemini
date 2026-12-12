import { NextResponse } from "next/server";

export async function GET() {
  const dbConfigured = Boolean(process.env.DATABASE_URL?.trim());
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
    llm_configured: Boolean(process.env.DEEPSEEK_API_KEY?.trim()),
  });
}
