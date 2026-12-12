import { NextResponse } from "next/server";
import { runEvalSuite } from "@/lib/server/eval";

export async function GET() {
  const report = await runEvalSuite();
  return NextResponse.json(report);
}

export async function POST() {
  const report = await runEvalSuite();
  return NextResponse.json(report);
}
