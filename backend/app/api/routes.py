"""HTTP routes for FastAPI backend."""
from __future__ import annotations

import time
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException

from app import hitl_store
from app.agents.checkpointer import get_checkpointer_backend
from app.agents.eval import run_eval_suite
from app.agents.rag import get_knowledge_store
from app.agents.supervisor import (
    get_hospital_graph,
    get_mermaid_graph,
    run_hospital_agent,
)
from app.agents.traces import add_trace, list_traces
from app.config import get_settings
from app.models.schemas import (
    ChatRequest,
    ChatResponse,
    EvalReport,
    HealthResponse,
    HITLDecision,
    HITLResponse,
    RiskLevel,
    SessionHistory,
    TraceRecord,
)

router = APIRouter()


@router.get("/health", response_model=HealthResponse)
async def health():
    settings = get_settings()
    return HealthResponse(
        status="healthy",
        version="1.1.0",
        env=settings.app_env,
        tracing_enabled=bool(settings.langchain_tracing_v2),
        llm_configured=settings.llm_configured,
        timestamp=datetime.now(timezone.utc),
    )


@router.get("/health/detail")
async def health_detail():
    settings = get_settings()
    store = get_knowledge_store()
    detail: dict = {
        "app_env": settings.app_env,
        "checkpointer": get_checkpointer_backend(),
        "database_url_set": settings.postgres_ready,
        "use_postgres_checkpointer": settings.use_postgres_checkpointer,
        "use_pgvector_rag": settings.use_pgvector_rag,
        "llm_configured": settings.llm_configured,
        "rag_backend": store.backend,
        "rag_docs_count": store.doc_count,
        "traces_count": len(list_traces(50)),
    }
    try:
        from app.db import ping

        detail["postgres"] = ping()
    except Exception as e:
        detail["postgres"] = {"ok": False, "error": str(e)}
    return detail


@router.post("/chat", response_model=ChatResponse)
async def chat(req: ChatRequest):
    settings = get_settings()
    if len(req.message) > settings.max_message_length:
        raise HTTPException(status_code=400, detail="消息过长")

    session_id = req.session_id or str(uuid.uuid4())
    t0 = time.perf_counter()

    force = req.force_agent.value if req.force_agent else None
    result = run_hospital_agent(
        message=req.message,
        session_id=session_id,
        force_agent=force,
    )

    latency = int((time.perf_counter() - t0) * 1000)
    trace_id = f"tr-{uuid.uuid4().hex[:12]}"

    if result.get("requires_hitl") and result.get("hitl_token"):
        hitl_store.save_pending(
            token=result["hitl_token"],
            session_id=session_id,
            message=req.message,
            draft_reply=result["reply"],
            agent_path=result.get("agent_path") or [],
            risk_level=result.get("risk_level", "high"),
        )

    add_trace(
        TraceRecord(
            trace_id=trace_id,
            session_id=session_id,
            user_message=req.message,
            agent_path=result.get("agent_path") or [],
            risk_level=RiskLevel(result.get("risk_level", "low")),
            requires_hitl=bool(result.get("requires_hitl")),
            tool_calls=result.get("tool_calls") or [],
            guardrails=result["guardrails"],
            steps=result.get("steps") or [],
            latency_ms=latency,
            mode=result.get("mode", "rule_fallback"),
            created_at=datetime.now(timezone.utc).isoformat(),
        )
    )

    return ChatResponse(
        reply=result["reply"],
        session_id=session_id,
        agent_path=result.get("agent_path") or [],
        risk_level=RiskLevel(result.get("risk_level", "low")),
        requires_hitl=bool(result.get("requires_hitl")),
        hitl_token=result.get("hitl_token"),
        tool_calls=result.get("tool_calls") or [],
        latency_ms=latency,
        guardrails=result.get("guardrails"),
        trace_id=trace_id,
    )


@router.post("/hitl/decide", response_model=HITLResponse)
async def hitl_decide(decision: HITLDecision):
    pending = hitl_store.pop_pending(decision.hitl_token)
    if not pending:
        return HITLResponse(status="expired", reply=None, session_id="")

    action = decision.action or ("approve" if decision.approved else "reject")

    if action == "modify":
        mod_note = (decision.note or "").strip() or "请补充线下就医提醒并谨慎用药。"
        t0 = time.perf_counter()
        regenerated = run_hospital_agent(
            message=pending["message"],
            session_id=pending["session_id"],
            doctor_revision_note=mod_note,
        )
        final_reply = (
            regenerated["reply"]
            + f"\n\n（已由医生 {decision.doctor_id} 指导修改并确认：{mod_note}）"
        )
        hitl_store.resolve(
            decision.hitl_token,
            status="modified",
            doctor_id=decision.doctor_id,
            note=mod_note,
        )
        add_trace(
            TraceRecord(
                trace_id=f"tr-{uuid.uuid4().hex[:12]}",
                session_id=pending["session_id"],
                user_message=f"[HITL Modify] {pending['message']}",
                agent_path=["hitl_modify"] + (regenerated.get("agent_path") or []),
                risk_level=RiskLevel(regenerated.get("risk_level", "high")),
                requires_hitl=False,
                tool_calls=regenerated.get("tool_calls") or [],
                guardrails=regenerated["guardrails"],
                steps=regenerated.get("steps") or [],
                latency_ms=int((time.perf_counter() - t0) * 1000),
                mode=regenerated.get("mode", "rule_fallback"),
                created_at=datetime.now(timezone.utc).isoformat(),
            )
        )
        return HITLResponse(
            status="modified",
            reply=final_reply,
            session_id=pending["session_id"],
            agent_path=["hitl_modify"] + (regenerated.get("agent_path") or []),
            requires_hitl=False,
        )

    if action == "reject" or not decision.approved:
        hitl_store.resolve(
            decision.hitl_token,
            status="rejected",
            doctor_id=decision.doctor_id,
            note=decision.note,
        )
        return HITLResponse(
            status="rejected",
            reply=f"医生（{decision.doctor_id}）已拒绝该请求。"
            + (f" 备注：{decision.note}" if decision.note else ""),
            session_id=pending["session_id"],
        )

    hitl_store.resolve(
        decision.hitl_token,
        status="approved",
        doctor_id=decision.doctor_id,
        note=decision.note,
    )
    return HITLResponse(
        status="approved",
        reply=pending["draft_reply"]
        + f"\n\n（已由医生 {decision.doctor_id} 确认"
        + (f"：{decision.note}" if decision.note else "")
        + "）",
        session_id=pending["session_id"],
    )


@router.get("/sessions/{session_id}", response_model=SessionHistory)
async def get_session(session_id: str):
    graph = get_hospital_graph()
    config = {"configurable": {"thread_id": session_id}}
    try:
        snap = graph.get_state(config)
        messages = []
        if snap and snap.values:
            for m in snap.values.get("messages") or []:
                messages.append(
                    {
                        "type": getattr(m, "type", "unknown"),
                        "content": getattr(m, "content", str(m)),
                    }
                )
        return SessionHistory(session_id=session_id, messages=messages)
    except Exception as e:
        raise HTTPException(status_code=404, detail=f"会话不存在或无法读取: {e}") from e


@router.get("/traces")
async def get_traces():
    return {
        "traces": [t.model_dump() for t in list_traces(20)],
        "mermaid": get_mermaid_graph(),
    }


@router.get("/eval", response_model=EvalReport)
@router.post("/eval", response_model=EvalReport)
async def run_eval():
    return run_eval_suite()
