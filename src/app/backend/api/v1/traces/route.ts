import { NextResponse } from "next/server";
import { traceStore } from "@/lib/server/stores";

const SUPERVISOR_MERMAID = `flowchart TD
  START([用户输入]) --> GUARD[Layer 1: 输入风控护栏]
  GUARD -->|危急拦截| BLOCK([紧急危机提示])
  GUARD -->|正常/高危| SUP{Supervisor 调度中心}
  SUP -->|分诊| TRIAGE[分诊专家 + 症状指南工具]
  SUP -->|预约/排班| APPT[预约专家 + 号源/医生排班工具]
  SUP -->|医保| INS[保险专家 + 医保政策工具]
  SUP -->|用药| DRUG[药品安全专家 + 相互作用工具]
  TRIAGE --> SUP
  APPT --> SUP
  INS --> SUP
  DRUG --> SUP
  SUP -->|FINISH| AUDIT[Layer 3/4: 输出审计 + RAG事实校验]
  AUDIT --> HITL{Layer 5: 需医生HITL审批?}
  HITL -->|否| END([返回患者])
  HITL -->|是| DOC[医生审批: 批准 / 修改重生成 / 驳回]
  DOC -->|修改重生成| SUP
  DOC -->|批准/驳回| END`;

export async function GET() {
  return NextResponse.json({
    traces: traceStore.list(20),
    mermaid: SUPERVISOR_MERMAID,
  });
}
