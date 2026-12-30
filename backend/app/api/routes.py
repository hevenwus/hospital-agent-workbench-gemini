"""HTTP routes for FastAPI backend (SSE streaming, RBAC Auth, Doctor HITL Queue, HIS health)."""
from __future__ import annotations

import json
import time
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

from app import hitl_store, mdt_store, patient_store
from app.agents.checkpointer import get_checkpointer_backend
from app.agents.eval import run_eval_suite
from app.agents.his_client import get_his_client
from app.agents.observability import compute_metrics, compute_metrics_from_records
from app.agents.pii import redact_pii
from app.agents.rag import get_knowledge_store
from app.agents.supervisor import (
    get_hospital_graph,
    get_mermaid_graph,
    run_hospital_agent,
    stream_hospital_agent,
)
from app.agents.traces import add_trace, list_traces, list_traces_filtered
from app.auth import (
    AuthPrincipal,
    authenticate_doctor,
    claim_doctor_passcode,
    create_access_token,
    get_auth_status,
    get_current_principal,
    register_doctor_account,
    require_doctor_role,
    revoke_token,
)
from app.config import get_settings
from app.db import list_audit_logs, list_chat_sessions, upsert_chat_session
from app.models.schemas import (
    AgentType,
    AuthMeResponse,
    AuthStatusResponse,
    ChatRequest,
    ChatResponse,
    ChatSessionSummary,
    ChatSessionsResponse,
    DepartmentSlotLoadStat,
    DoctorAuthRequest,
    DoctorDutyRecord,
    DoctorDutyUpdateRequest,
    DoctorScheduleBoardResponse,
    EvalReport,
    HealthResponse,
    HITLDecision,
    HITLResponse,
    MdtInvitationRecord,
    MdtInvitationsResponse,
    MdtInviteRequest,
    MdtInviteStatusUpdate,
    MdtMinutesUpdate,
    MetricsResponse,
    PatientRecord,
    PatientRecordCreate,
    PatientRecordsResponse,
    PatientRecordUpdate,
    PatientReportExport,
    PatientSessionRequest,
    PatientVisitCreate,
    RiskLevel,
    SessionHistory,
    TokenResponse,
    TraceExportReport,
    TraceRecord,
)

router = APIRouter()


def _persist_chat_outcome(
    *,
    req: ChatRequest,
    session_id: str,
    result: dict,
    latency_ms: int,
    trace_id: str,
) -> ChatResponse:
    safe_message = redact_pii(req.message).redacted_text
    if result.get("requires_hitl") and result.get("hitl_token"):
        hitl_store.save_pending(
            token=result["hitl_token"],
            session_id=session_id,
            message=safe_message,
            draft_reply=result["reply"],
            agent_path=result.get("agent_path") or [],
            risk_level=result.get("risk_level", "high"),
            tool_calls=result.get("tool_calls") or [],
        )

    upsert_chat_session(
        session_id=session_id,
        title=safe_message[:22],
        patient_id=req.patient_id,
        last_risk=str(result.get("risk_level", "low")),
        handoff_summary=result.get("handoff_summary") or {},
    )

    add_trace(
        TraceRecord(
            trace_id=trace_id,
            session_id=session_id,
            user_message=safe_message,
            agent_path=result.get("agent_path") or [],
            risk_level=RiskLevel(result.get("risk_level", "low")),
            requires_hitl=bool(result.get("requires_hitl")),
            tool_calls=result.get("tool_calls") or [],
            guardrails=result["guardrails"],
            steps=result.get("steps") or [],
            latency_ms=latency_ms,
            mode=result.get("mode", "rule_fallback"),
            routing_reason=result.get("routing_reason"),
            handoff_summary=result.get("handoff_summary") or {},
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
        latency_ms=latency_ms,
        guardrails=result.get("guardrails"),
        trace_id=trace_id,
        routing_reason=result.get("routing_reason"),
        handoff_summary=result.get("handoff_summary") or {},
        steps=result.get("steps") or [],
    )


@router.get("/health", response_model=HealthResponse)
async def health():
    settings = get_settings()
    return HealthResponse(
        status="healthy",
        version="3.0.0",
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
        "fallback_llm_configured": settings.fallback_llm_configured,
        "his_configured": settings.his_configured,
        "his_timeout_seconds": settings.his_timeout_seconds,
        "rag_backend": store.backend,
        "rag_docs_count": store.doc_count,
        "traces_count": len(list_traces(50)),
    }
    try:
        from app.redis_store import redis_backend_status

        detail["redis"] = redis_backend_status()
    except Exception as e:
        detail["redis"] = {"configured": False, "backend": "memory", "error": str(e)}
    try:
        from app.db import ping

        detail["postgres"] = ping()
    except Exception as e:
        detail["postgres"] = {"ok": False, "error": str(e)}
    return detail


# ---------------------------------------------------------------------------
# Phase 2: RBAC Authentication Endpoints
# ---------------------------------------------------------------------------


@router.get("/auth/status", response_model=AuthStatusResponse)
async def auth_status():
    return AuthStatusResponse(**get_auth_status())


@router.post("/auth/doctor/claim", response_model=TokenResponse)
async def auth_doctor_claim(req: DoctorAuthRequest):
    principal = claim_doctor_passcode(req.doctor_id, req.passcode)
    token, expires_in = create_access_token(subject=principal.sub, role="doctor")
    return TokenResponse(
        access_token=token,
        role="doctor",
        user_id=principal.sub,
        expires_in=expires_in,
    )


@router.post("/auth/doctor/login", response_model=TokenResponse)
async def auth_doctor_login(req: DoctorAuthRequest, request: Request):
    forwarded = request.headers.get("x-forwarded-for") or ""
    client_ip = forwarded.split(",")[0].strip() if forwarded else (request.client.host if request.client else None)
    principal = authenticate_doctor(req.doctor_id, req.passcode, client_ip=client_ip)
    token, expires_in = create_access_token(subject=principal.sub, role="doctor")
    return TokenResponse(
        access_token=token,
        role="doctor",
        user_id=principal.sub,
        expires_in=expires_in,
    )


@router.post("/auth/doctor/register")
async def auth_doctor_register(
    req: DoctorAuthRequest,
    doctor: AuthPrincipal = Depends(require_doctor_role),
):
    return register_doctor_account(req.doctor_id, req.passcode, created_by=doctor.sub)


@router.post("/auth/logout")
async def auth_logout(principal: AuthPrincipal = Depends(get_current_principal)):
    revoke_token(principal.jti, principal.exp)
    return {"status": "logged_out", "user_id": principal.sub}


@router.post("/auth/patient/session", response_model=TokenResponse)
async def auth_patient_session(req: PatientSessionRequest | None = None):
    pid = (req.patient_id or "").strip() if req else ""
    subject = pid or f"pat-{uuid.uuid4().hex[:8]}"
    token, expires_in = create_access_token(subject=subject, role="patient")
    return TokenResponse(
        access_token=token,
        role="patient",
        user_id=subject,
        expires_in=expires_in,
    )


@router.get("/auth/me", response_model=AuthMeResponse)
async def auth_me(principal: AuthPrincipal = Depends(get_current_principal)):
    return AuthMeResponse(user_id=principal.sub, role=principal.role, exp=principal.exp)


# ---------------------------------------------------------------------------
# Chat & Streaming Endpoints
# ---------------------------------------------------------------------------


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
    return _persist_chat_outcome(
        req=req,
        session_id=session_id,
        result=result,
        latency_ms=latency,
        trace_id=trace_id,
    )


@router.post("/chat/stream")
async def chat_stream(req: ChatRequest):
    settings = get_settings()
    if len(req.message) > settings.max_message_length:
        raise HTTPException(status_code=400, detail="消息过长")

    session_id = req.session_id or str(uuid.uuid4())
    force = req.force_agent.value if req.force_agent else None

    def event_generator():
        t0 = time.perf_counter()
        trace_id = f"tr-{uuid.uuid4().hex[:12]}"
        try:
            for item in stream_hospital_agent(
                message=req.message,
                session_id=session_id,
                force_agent=force,
            ):
                ev = item["event"]
                data = item["data"]
                if ev == "final":
                    latency = int((time.perf_counter() - t0) * 1000)
                    resp = _persist_chat_outcome(
                        req=req,
                        session_id=session_id,
                        result=data,
                        latency_ms=latency,
                        trace_id=trace_id,
                    )
                    payload = resp.model_dump(mode="json")
                    yield f"event: final\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                else:
                    yield f"event: {ev}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
            yield f"event: done\ndata: {json.dumps({'session_id': session_id, 'trace_id': trace_id})}\n\n"
        except Exception as e:
            err = {"error": str(e), "session_id": session_id}
            yield f"event: error\ndata: {json.dumps(err, ensure_ascii=False)}\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------------------------------------------------------------------
# Phase 2: RBAC-Protected Doctor HITL Review Console Endpoints
# ---------------------------------------------------------------------------


@router.get("/hitl/pending")
async def get_hitl_pending(
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    return {"items": hitl_store.list_pending(50)}


@router.get("/hitl/history")
async def get_hitl_history(
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    return {"items": hitl_store.list_history(50)}


@router.get("/hitl/session/{session_id}")
async def get_hitl_session_evidence(
    session_id: str,
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    graph = get_hospital_graph()
    config = {"configurable": {"thread_id": session_id}}
    messages: list[dict] = []
    try:
        snap = graph.get_state(config)
        if snap and snap.values:
            for m in snap.values.get("messages") or []:
                extra = getattr(m, "additional_kwargs", None) or {}
                if extra.get("internal_worker"):
                    continue
                messages.append(
                    {
                        "type": getattr(m, "type", "unknown"),
                        "content": getattr(m, "content", str(m)),
                    }
                )
    except Exception:
        messages = []

    db_traces = [t for t in list_audit_logs(50) if t.get("session_id") == session_id]
    if not db_traces:
        db_traces = [
            t.model_dump() for t in list_traces(50) if t.session_id == session_id
        ]
    return {"session_id": session_id, "messages": messages, "traces": db_traces}


@router.post("/hitl/decide", response_model=HITLResponse)
async def hitl_decide(
    decision: HITLDecision,
    doctor: AuthPrincipal = Depends(require_doctor_role),
):
    pending = hitl_store.pop_pending(decision.hitl_token)
    if not pending:
        return HITLResponse(status="expired", reply=None, session_id="")

    doctor_id = doctor.sub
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
            + f"\n\n（已由医生 {doctor_id} 指导修改并确认：{mod_note}）"
        )
        hitl_store.resolve(
            decision.hitl_token,
            status="modified",
            doctor_id=doctor_id,
            note=mod_note,
            pending_snapshot=pending,
        )
        add_trace(
            TraceRecord(
                trace_id=f"tr-{uuid.uuid4().hex[:12]}",
                session_id=pending["session_id"],
                user_message=f"[HITL Modify by {doctor_id}] {pending['message']}",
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
            doctor_id=doctor_id,
            note=decision.note,
            pending_snapshot=pending,
        )
        return HITLResponse(
            status="rejected",
            reply=f"医生（{doctor_id}）已拒绝该请求。"
            + (f" 备注：{decision.note}" if decision.note else ""),
            session_id=pending["session_id"],
        )

    hitl_store.resolve(
        decision.hitl_token,
        status="approved",
        doctor_id=doctor_id,
        note=decision.note,
        pending_snapshot=pending,
    )
    return HITLResponse(
        status="approved",
        reply=pending["draft_reply"]
        + f"\n\n（已由医生 {doctor_id} 确认"
        + (f"：{decision.note}" if decision.note else "")
        + "）",
        session_id=pending["session_id"],
    )


# ---------------------------------------------------------------------------
# Sessions, Traces & Eval Endpoints
# ---------------------------------------------------------------------------


@router.get("/sessions", response_model=ChatSessionsResponse)
async def get_sessions(
    _principal: AuthPrincipal = Depends(get_current_principal),
):
    rows = list_chat_sessions(50)
    if rows:
        return ChatSessionsResponse(
            sessions=[
                ChatSessionSummary(
                    session_id=r["session_id"],
                    title=r["title"],
                    patient_id=r.get("patient_id"),
                    last_risk=RiskLevel(r.get("last_risk") or "low"),
                    created_at=r.get("created_at"),
                    updated_at=r.get("updated_at"),
                )
                for r in rows
            ]
        )

    seen: dict[str, ChatSessionSummary] = {}
    for tr in list_traces(50):
        if tr.session_id not in seen:
            seen[tr.session_id] = ChatSessionSummary(
                session_id=tr.session_id,
                title=tr.user_message[:22] or "新会话",
                last_risk=tr.risk_level,
                created_at=tr.created_at,
                updated_at=tr.created_at,
            )
    return ChatSessionsResponse(sessions=list(seen.values()))


@router.get("/sessions/{session_id}", response_model=SessionHistory)
async def get_session(
    session_id: str,
    _principal: AuthPrincipal = Depends(get_current_principal),
):
    graph = get_hospital_graph()
    config = {"configurable": {"thread_id": session_id}}
    try:
        snap = graph.get_state(config)
        messages = []
        if snap and snap.values:
            for m in snap.values.get("messages") or []:
                extra = getattr(m, "additional_kwargs", None) or {}
                if extra.get("internal_worker"):
                    continue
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
async def get_traces(
    limit: int = Query(default=50, ge=1, le=200),
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    return {
        "traces": [t.model_dump() for t in list_traces(limit)],
        "mermaid": get_mermaid_graph(),
    }


@router.get("/traces/export", response_model=TraceExportReport)
async def export_traces(
    limit: int = Query(default=500, ge=1, le=2000),
    agent: AgentType | None = Query(default=None),
    q: str | None = Query(default=None, max_length=200),
    session_id: str | None = Query(default=None, max_length=128),
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    agent_val = agent.value if agent else None
    records = list_traces_filtered(
        limit=limit,
        agent=agent_val,
        query=q,
        session_id=session_id,
    )
    agg_metrics = compute_metrics_from_records(records)
    now = datetime.now(timezone.utc)
    report = TraceExportReport(
        exported_at=now.isoformat(),
        version="3.0.0",
        total_traces=len(records),
        filters={
            "limit": limit,
            "agent": agent_val or "all",
            "q": q or "",
            "session_id": session_id or "",
        },
        metrics=agg_metrics,
        agent_stats=agg_metrics.agent_stats,
        mermaid=get_mermaid_graph(),
        traces=records,
    )
    filename = f"hospital-agent-traces-{now.strftime('%Y%m%d-%H%M%S')}.json"
    return JSONResponse(
        content=report.model_dump(mode="json"),
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/metrics", response_model=MetricsResponse)
async def get_metrics(
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    return compute_metrics(200)


@router.get("/eval", response_model=EvalReport)
@router.post("/eval", response_model=EvalReport)
async def run_eval(
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    return run_eval_suite()


@router.get("/doctors/schedules", response_model=DoctorScheduleBoardResponse)
async def get_doctor_schedule_board(
    department: str | None = Query(default=None, max_length=64),
    status: str | None = Query(default=None, max_length=32),
):
    his = get_his_client()
    all_rows = his.get_duty_board()
    departments = list(dict.fromkeys(r["department"] for r in all_rows))
    filtered = his.get_duty_board(department=department, status=status)
    slot_stats = his.get_slot_load_stats(department=department)
    return DoctorScheduleBoardResponse(
        doctors=[DoctorDutyRecord(**r) for r in filtered],
        departments=departments,
        slot_load_stats=[DepartmentSlotLoadStat(**s) for s in slot_stats],
        refreshed_at=datetime.now(timezone.utc).isoformat(),
    )


@router.patch("/doctors/{doctor_id}/status", response_model=DoctorDutyRecord)
async def update_doctor_duty_status(
    doctor_id: str,
    body: DoctorDutyUpdateRequest,
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    his = get_his_client()
    updated = his.update_doctor_duty_status(
        doctor_id,
        duty_status=body.duty_status,
        consultation_room=body.consultation_room,
    )
    if not updated:
        raise HTTPException(status_code=404, detail=f"未找到医生排班记录：{doctor_id}")
    return DoctorDutyRecord(**updated)


# ---------------------------------------------------------------------------
# Patient Electronic Medical Records (病历档案管理)
# ---------------------------------------------------------------------------


@router.get("/patients", response_model=PatientRecordsResponse)
async def list_patients_endpoint(
    q: str | None = Query(default=None, max_length=120),
    limit: int = Query(default=100, ge=1, le=200),
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    items = patient_store.list_patients(query=q, limit=limit)
    return PatientRecordsResponse(
        patients=[PatientRecord(**item) for item in items],
        total=len(items),
    )


@router.get("/patients/{patient_id}", response_model=PatientRecord)
async def get_patient_endpoint(
    patient_id: str,
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    record = patient_store.get_patient(patient_id)
    if not record:
        raise HTTPException(status_code=404, detail=f"未找到患者病历档案：{patient_id}")
    return PatientRecord(**record)


@router.post("/patients", response_model=PatientRecord)
async def create_patient_endpoint(
    body: PatientRecordCreate,
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    try:
        record = patient_store.create_patient(body)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return PatientRecord(**record)


@router.patch("/patients/{patient_id}", response_model=PatientRecord)
async def update_patient_endpoint(
    patient_id: str,
    body: PatientRecordUpdate,
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    updated = patient_store.update_patient(patient_id, body)
    if not updated:
        raise HTTPException(status_code=404, detail=f"未找到患者病历档案：{patient_id}")
    return PatientRecord(**updated)


@router.post("/patients/{patient_id}/visits", response_model=PatientRecord)
async def add_patient_visit_endpoint(
    patient_id: str,
    body: PatientVisitCreate,
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    updated = patient_store.add_patient_visit(patient_id, body)
    if not updated:
        raise HTTPException(status_code=404, detail=f"未找到患者病历档案：{patient_id}")
    return PatientRecord(**updated)


@router.get("/patients/{patient_id}/export", response_model=PatientReportExport)
async def export_patient_report_endpoint(
    patient_id: str,
    format: str = Query(default="json", pattern="^(json|markdown)$"),
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    record = patient_store.get_patient(patient_id)
    if not record:
        raise HTTPException(status_code=404, detail=f"未找到患者病历档案：{patient_id}")
    related_mdt = mdt_store.list_invitations(patient_id=record["patient_id"], limit=50)
    report = patient_store.build_patient_export_report(record["patient_id"], related_mdt)
    if not report:
        raise HTTPException(status_code=404, detail=f"未找到患者病历档案：{patient_id}")

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    mrn_safe = "".join(c for c in str(record["mrn"]) if c.isalnum() or c in ("-", "_")) or record["patient_id"]
    if format == "markdown":
        filename = f"patient-emr-{mrn_safe}-{stamp}.md"
        return Response(
            content=report["markdown_summary"],
            media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    filename = f"patient-emr-{mrn_safe}-{stamp}.json"
    validated = PatientReportExport(**report)
    return JSONResponse(
        content=validated.model_dump(mode="json"),
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------------------------------------------------------------------
# Hospital MDT (Multi-Disciplinary Team) Consultation Invitations
# ---------------------------------------------------------------------------


@router.get("/mdt/invitations", response_model=MdtInvitationsResponse)
async def list_mdt_invitations_endpoint(
    doctor_id: str | None = Query(default=None, max_length=64),
    status: str | None = Query(default=None, max_length=32),
    limit: int = Query(default=50, ge=1, le=200),
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    items = mdt_store.list_invitations(doctor_id=doctor_id, status=status, limit=limit)
    return MdtInvitationsResponse(
        invitations=[MdtInvitationRecord(**item) for item in items],
        total=len(items),
    )


@router.post("/doctors/{doctor_id}/mdt-invite", response_model=MdtInvitationRecord)
async def send_mdt_invite_endpoint(
    doctor_id: str,
    body: MdtInviteRequest,
    doctor: AuthPrincipal = Depends(require_doctor_role),
):
    inviter = f"医师 {doctor.sub}"
    try:
        created = mdt_store.send_mdt_invitation(
            doctor_id,
            body,
            invited_by=inviter,
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return MdtInvitationRecord(**created)


@router.patch("/mdt/invitations/{invite_id}", response_model=MdtInvitationRecord)
async def update_mdt_invite_status_endpoint(
    invite_id: str,
    body: MdtInviteStatusUpdate,
    doctor: AuthPrincipal = Depends(require_doctor_role),
):
    updated = mdt_store.update_invitation_status(
        invite_id,
        body.status,
        actor=f"医师 {doctor.sub}",
        note=body.note,
    )
    if not updated:
        raise HTTPException(status_code=404, detail=f"未找到 MDT 会诊邀请：{invite_id}")
    return MdtInvitationRecord(**updated)


@router.post("/mdt/invitations/{invite_id}/minutes", response_model=MdtInvitationRecord)
async def save_mdt_minutes_endpoint(
    invite_id: str,
    body: MdtMinutesUpdate,
    doctor: AuthPrincipal = Depends(require_doctor_role),
):
    updated = mdt_store.save_consultation_minutes(
        invite_id,
        body.consultation_minutes,
        actor=f"医师 {doctor.sub}",
        mark_completed=body.mark_completed,
    )
    if not updated:
        raise HTTPException(status_code=404, detail=f"未找到 MDT 会诊邀请：{invite_id}")
    return MdtInvitationRecord(**updated)


# ---------------------------------------------------------------------------
# Phase 4: Deep Agents Long-Running Clinical Tasks (Doctor Only)
# ---------------------------------------------------------------------------


from app.agents.deep_tasks import DeepTaskRequest, DeepTaskResult, run_deep_task  # noqa: E402


@router.post("/tasks/deep", response_model=DeepTaskResult)
async def deep_task_endpoint(
    body: DeepTaskRequest,
    _doctor: AuthPrincipal = Depends(require_doctor_role),
):
    return run_deep_task(body)



