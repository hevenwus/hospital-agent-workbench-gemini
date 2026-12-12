import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    status: "healthy",
    version: "1.1.0",
    env: process.env.APP_ENV || "development",
    tracing_enabled: process.env.LANGCHAIN_TRACING_V2 === "true",
    timestamp: new Date().toISOString(),
  });
}
