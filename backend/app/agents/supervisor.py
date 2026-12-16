"""Multi-agent Supervisor + expert workers — LangGraph StateGraph with Phase 3 handoffs, PII redaction, and deterministic fallback."""
from __future__ import annotations

import json
import logging
import operator
import re
import time
import uuid
from datetime import datetime, timezone
from typing import Annotated, Any, Generator, Literal, TypedDict

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import BaseTool
from langgraph.graph import END, START, StateGraph

from app.agents.checkpointer import get_checkpointer
from app.agents.guardrails import (
    fact_check_hint,
    filter_tools_by_permission,
    input_guardrail,
    output_audit,
    should_escalate_to_hitl,
)
from app.agents.his_client import get_his_client
from app.agents.llm import has_llm_key, invoke_with_fallback
from app.agents.pii import redact_pii
from app.agents.tools import (
    APPOINTMENT_TOOLS,
    DRUG_TOOLS,
    INSURANCE_TOOLS,
    TRIAGE_TOOLS,
    execute_tool_with_audit,
)
from app.config import get_settings
from app.models.schemas import GuardrailSummary, RiskLevel, ToolCallInfo, TraceStep

logger = logging.getLogger("hospital-agent.supervisor")

_CANONICAL_ORDER = ("triage", "appointment", "drug", "insurance")
_MAX_SUPERVISOR_HOPS = 6


def _preview(text: str, limit: int = 160) -> str:
    clean = " ".join((text or "").split())
    if len(clean) <= limit:
        return clean
    return clean[: limit - 1] + "…"


def _merge_handoff(left: dict[str, Any] | None, right: dict[str, Any] | None) -> dict[str, Any]:
    merged = dict(left or {})
    if right:
        merged.update(right)
    return merged


def _is_reset_marker(item: Any) -> bool:
    return item == "__RESET__" or (
        isinstance(item, dict) and item.get("__reset__") is True
    )


def _turn_list_reducer(left: list[Any] | None, right: list[Any] | None) -> list[Any]:
    """Accumulate items within a single turn while allowing clean per-turn resets across checkpointer turns."""
    if right is None:
        return list(left or [])
    if right and _is_reset_marker(right[0]):
        return [item for item in right[1:] if not _is_reset_marker(item)]
    return [item for item in list(left or []) + list(right) if not _is_reset_marker(item)]


class HospitalState(TypedDict):
    messages: Annotated[list[BaseMessage], operator.add]
    next_agent: str
    force_agent: str
    doctor_revision_note: str
    agent_path: Annotated[list[str], _turn_list_reducer]
    handoff_context: Annotated[dict[str, Any], _merge_handoff]
    routing_plan: list[str]
    routing_reason: str
    hop_count: int
    triage_result: str
    appointment_result: str
    insurance_result: str
    drug_result: str
    risk_level: str
    input_reason: str | None
    pii_redacted_count: int
    pii_categories: list[str]
    prompt_injection_blocked: bool
    output_safe: bool
    output_reason: str | None
    guard_llm_checked: bool
    fact_check_hint: str | None
    requires_hitl: bool
    hitl_token: str | None
    final_reply: str
    tool_calls_log: Annotated[list[dict[str, Any]], _turn_list_reducer]
    steps_log: Annotated[list[dict[str, Any]], _turn_list_reducer]
    mode: str


TRIAGE_SYSTEM = (
    "You are the triage expert. Analyze symptoms, determine urgency (routine/urgent/emergency), "
    "and suggest a target department using tools. Use any shared handoff_context provided. "
    "No definitive diagnosis. Reply in Chinese."
)
APPOINTMENT_SYSTEM = (
    "You are the appointment expert. Use shared handoff_context (especially recommended_department and urgency) "
    "when the user did not repeat the department name. Query slots or doctor schedules with tools. Reply in Chinese."
)
INSURANCE_SYSTEM = (
    "You are the insurance expert. Answer reimbursement questions with tools, referencing the triaged department "
    "from handoff_context if present. Reply in Chinese."
)
DRUG_SYSTEM = (
    "You are the drug safety expert. Always use interaction/RAG tools. Never prescribe. Reply in Chinese."
)
SUPERVISOR_SYSTEM = """You are the hospital workbench Supervisor orchestrating 4 specialists:
- triage: symptom evaluation, urgency & department recommendation (MUST run before appointment/insurance if symptoms are present)
- drug: drug interaction & medication safety checks
- appointment: doctor schedules & HIS outpatient slot lookup
- insurance: medical insurance reimbursement guidance

Inspect conversation history, completed experts, and shared handoff_context, then return ONLY JSON:
{"next": "triage|drug|appointment|insurance|FINISH", "reason": "<short Chinese routing rationale>"}"""


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _infer_department_from_context(
    message: str,
    messages: list[BaseMessage],
    handoff: dict[str, Any] | None = None,
) -> tuple[str, bool]:
    """Resolve department prioritizing Triage Agent handoff, then message, then conversation history."""
    if handoff and handoff.get("recommended_department"):
        return str(handoff["recommended_department"]), True
    departments = get_his_client().list_known_departments() or ["神经内科"]
    for d in departments:
        if d in message:
            return d, False
    for m in reversed(messages):
        content = str(getattr(m, "content", ""))
        for d in departments:
            if d in content:
                return d, False
    return departments[0], False


def _infer_triage_department(message: str) -> tuple[str, str, str]:
    """Return (short_dept_name, display_dept_text, urgency)."""
    if re.search(r"胸痛|胸闷|压榨|呼吸困难|晕厥|昏迷|大汗|呕血|剧烈头痛", message):
        if re.search(r"胸痛|胸闷|心悸|心跳", message):
            return (
                "心内科",
                "心内科 / 急诊科（若伴压榨性胸痛、大汗或呼吸困难，请立即前往急诊绿色通道）",
                "emergency",
            )
        return ("急诊", "急诊科（存在急性警示症状，建议立即优先急诊排查）", "emergency")
    if re.search(r"头痛|头疼|头晕|麻木", message):
        return (
            "神经内科",
            "神经内科（若突发剧烈头痛或高热不退，请前往急诊科）",
            "urgent" if re.search(r"发烧|高烧|高热|3天|三天", message) else "routine",
        )
    if re.search(r"心悸|心跳", message):
        return ("心内科", "心内科（如症状持续加重请及时急诊）", "urgent")
    if re.search(r"腹痛|肚子痛|黑便|反酸|胃痛", message):
        return ("消化内科", "消化内科（如剧烈持续腹痛，请前往急诊科）", "routine")
    if re.search(r"发烧|低烧|发热|咳嗽", message):
        return ("普通内科", "普通内科 / 发热门诊", "routine")
    return ("普通内科", "普通内科", "routine")


def _classify_by_rules(message: str, messages: list[BaseMessage]) -> list[str]:
    matched: set[str] = set()
    if re.search(r"阿司匹林|华法林|布洛芬|二甲双胍|造影剂|头孢|酒精|药|相互作用|一起吃|同服|联用|处方|开点|开药", message):
        matched.add("drug")
    if re.search(
        r"头痛|头疼|头晕|麻木|发烧|低烧|发热|症状|哪个科|挂什么科|看什么科|胸痛|胸闷|心悸|心跳|呼吸困难|晕厥|呕血|腹痛|肚子痛|胃痛|反酸|黑便|咳嗽|不舒服",
        message,
    ):
        matched.add("triage")
    known_doctors = get_his_client().list_known_doctor_names()
    if (
        re.search(r"想挂|挂.{0,6}科|预约|挂号|号源|有没有号|几点|门诊|排班|出诊|坐诊|这个科|那个科|挂个号", message)
        or any(doc in message for doc in known_doctors)
    ):
        matched.add("appointment")
    if re.search(r"医保|保险|报销|报多少|结算|自费|统筹", message):
        matched.add("insurance")

    if not matched and messages:
        last_text = str(getattr(messages[-1], "content", ""))
        if re.search(r"排班|医生|几点|号", message):
            matched.add("appointment")
        elif "药" in last_text:
            matched.add("drug")

    ordered = [a for a in _CANONICAL_ORDER if a in matched]
    return ordered or ["triage"]


def _describe_routing_plan(plan: list[str], forced: str = "") -> str:
    if forced and forced != "supervisor":
        return f"强制指定专家执行：{forced}"
    labels = {
        "triage": "分诊定位科室与急迫度",
        "drug": "药品相互作用安全核查",
        "appointment": "HIS 排班与号源协同查询",
        "insurance": "医保报销政策核对",
    }
    if len(plan) > 1:
        return "多 Agent 协同编排：" + " → ".join(labels.get(a, a) for a in plan)
    if plan:
        return "单专家路由：" + labels.get(plan[0], plan[0])
    return "已完成全部分析，汇总审计输出"


def _run_worker_locally(
    agent: str,
    message: str,
    messages: list[BaseMessage],
    risk_level: RiskLevel,
    handoff: dict[str, Any] | None = None,
    doctor_note: str = "",
) -> tuple[str, list[dict[str, Any]], dict[str, Any]]:
    tool_logs: list[dict[str, Any]] = []
    handoff_delta: dict[str, Any] = {}
    handoff = handoff or {}

    if agent == "drug":
        known = get_his_client().list_known_drugs()
        found = [d for d in known if d in message]
        if len(found) >= 2:
            tc = execute_tool_with_audit(
                "check_drug_interaction",
                {"drug_a": found[0], "drug_b": found[1]},
                risk_level,
            )
            tool_logs.append(tc.model_dump())
            interaction_high = "高风险" in (tc.result or "") or "禁止" in (tc.result or "")
            handoff_delta = {
                "checked_drugs": found,
                "drug_interaction_risk": "high" if interaction_high else "moderate",
            }
            reply = (
                f"针对「{found[0]}」与「{found[1]}」的用药安全核查结果：\n{tc.result}\n"
                "请勿自行调整抗凝或处方用药剂量，具体方案需由执业医师或临床药师评估。"
            )
        else:
            tc = execute_tool_with_audit("medical_knowledge_search", {"query": message}, risk_level)
            tool_logs.append(tc.model_dump())
            handoff_delta = {
                "checked_drugs": found,
                "drug_interaction_risk": "high" if risk_level == RiskLevel.HIGH else "low",
            }
            reply = f"药品安全提示：处方药及联合用药需由执业医师面诊开具与评估。\n\n知识库检索参考：\n{tc.result}"
        if doctor_note:
            reply += f"\n\n【结合医生修订要求】{doctor_note}"
        return reply, tool_logs, handoff_delta

    if agent == "triage":
        tc = execute_tool_with_audit("search_symptom_guide", {"symptoms": message}, risk_level)
        tool_logs.append(tc.model_dump())
        short_dept, display_dept, urgency = _infer_triage_department(message)
        matched_doc = get_his_client().pick_recommended_doctor(short_dept)
        handoff_delta = {
            "recommended_department": short_dept,
            "triage_urgency": urgency,
            "triage_summary": display_dept,
        }
        doc_line = ""
        if matched_doc:
            handoff_delta["recommended_doctor"] = matched_doc["name"]
            handoff_delta["recommended_doctor_title"] = matched_doc["title"]
            handoff_delta["recommended_doctor_room"] = matched_doc["consultation_room"]
            handoff_delta["recommended_doctor_status"] = matched_doc["duty_label"]
            doc_line = (
                f"\n匹配值班/会诊医生：**{matched_doc['name']}**（{matched_doc['title']} · "
                f"{matched_doc['duty_label']} · {matched_doc['consultation_room']}）"
            )
        reply = (
            f"根据您描述的情况，建议优先就诊科室：**{display_dept}**。{doc_line}\n\n"
            f"{tc.result}\n\n"
            "如症状持续加重、持续高热超过3天或出现警示症状，请及时就医。"
        )
        if doctor_note:
            reply += f"\n\n【结合医生修订要求】{doctor_note}"
        return reply, tool_logs, handoff_delta

    if agent == "appointment":
        dept, from_triage = _infer_department_from_context(message, messages, handoff)
        urgency = str(handoff.get("triage_urgency") or "routine")
        known_doctors = get_his_client().list_known_doctor_names()
        doc_name = next((n for n in known_doctors if n in message), None)
        if re.search(r"出诊|排班|坐诊", message) or doc_name:
            tc_sched = execute_tool_with_audit(
                "get_doctor_schedule",
                {"doctor_name": doc_name, "department": dept},
                risk_level,
            )
            tool_logs.append(tc_sched.model_dump())
        pref_date = (
            "__timeout__"
            if "__timeout__" in message
            else ("2026-12-12" if "明天" in message else ("2026-12-11" if "今天" in message else None))
        )
        tc_slots = execute_tool_with_audit(
            "query_appointment_slots",
            {"department": dept, "preferred_date": pref_date},
            risk_level,
        )
        tool_logs.append(tc_slots.model_dump())
        details = "\n\n".join(str(t.get("result") or "") for t in tool_logs)
        handoff_prefix = (
            f"（已承接分诊专家推荐科室：{dept}"
            + (" · 急迫度较高，请优先线下/急诊通道" if urgency == "emergency" else "")
            + "）\n"
            if from_triage
            else ""
        )
        handoff_delta = {
            "appointment_department": dept,
            "appointment_inherited_from_triage": from_triage,
        }
        reply = (
            f"为您查询到「{dept}」相关预约与排班信息：\n"
            f"{handoff_prefix}{details}\n\n"
            "预约门诊请提前准备好患者就诊卡号、就诊科室及期望就诊时段。"
        )
        if doctor_note:
            reply += f"\n\n【结合医生修订要求】{doctor_note}"
        return reply, tool_logs, handoff_delta

    ins_type = "居民医保" if "居民医保" in message else ("自费" if "自费" in message else "职工医保")
    triaged_dept = handoff.get("recommended_department") or handoff.get("appointment_department")
    query_text = f"{triaged_dept} {message}" if triaged_dept else message
    tc_ins = execute_tool_with_audit(
        "check_insurance_coverage",
        {"service": query_text, "insurance_type": ins_type},
        risk_level,
    )
    tool_logs.append(tc_ins.model_dump())
    policy = get_his_client().get_insurance_policy(ins_type)
    ratio_line = (
        f"{policy['summary']}\n\n"
        if policy and policy.get("summary")
        else ""
    )
    dept_note = f"（已协同关联分诊/挂号科室：{triaged_dept}）\n" if triaged_dept else ""
    handoff_delta = {
        "insurance_type": ins_type,
        "insurance_department": triaged_dept,
    }
    reply = f"{ins_type}门诊报销参考说明：\n{dept_note}{ratio_line}{tc_ins.result}"
    if doctor_note:
        reply += f"\n\n【结合医生修订要求】{doctor_note}"
    return reply, tool_logs, handoff_delta


def _extract_handoff_from_llm(
    agent_name: str,
    message: str,
    content: str,
    handoff: dict[str, Any],
) -> dict[str, Any]:
    if agent_name == "triage":
        short_dept, display_dept, urgency = _infer_triage_department(f"{message} {content}")
        matched_doc = get_his_client().pick_recommended_doctor(short_dept)
        delta: dict[str, Any] = {
            "recommended_department": short_dept,
            "triage_urgency": urgency,
            "triage_summary": display_dept,
        }
        if matched_doc:
            delta["recommended_doctor"] = matched_doc["name"]
            delta["recommended_doctor_title"] = matched_doc["title"]
            delta["recommended_doctor_room"] = matched_doc["consultation_room"]
            delta["recommended_doctor_status"] = matched_doc["duty_label"]
        return delta
    if agent_name == "drug":
        known = get_his_client().list_known_drugs()
        found = [d for d in known if d in message or d in content]
        return {
            "checked_drugs": found,
            "drug_interaction_risk": "high" if ("高风险" in content or "禁止" in content) else "low",
        }
    if agent_name == "appointment":
        dept, from_triage = _infer_department_from_context(message, [], handoff)
        return {
            "appointment_department": dept,
            "appointment_inherited_from_triage": from_triage,
        }
    if agent_name == "insurance":
        return {
            "insurance_type": "居民医保" if "居民医保" in message else "职工医保",
            "insurance_department": handoff.get("recommended_department")
            or handoff.get("appointment_department"),
        }
    return {}


def _run_expert(
    state: HospitalState,
    system_prompt: str,
    tools: list[BaseTool],
    result_key: str,
    agent_name: str,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    risk_level = RiskLevel(state.get("risk_level") or RiskLevel.LOW.value)
    last_human = next(
        (str(m.content) for m in reversed(state["messages"]) if isinstance(m, HumanMessage)),
        "",
    )
    doctor_note = state.get("doctor_revision_note") or ""
    handoff = dict(state.get("handoff_context") or {})
    input_summary = f"query={_preview(last_human, 100)}" + (
        f" | handoff={json.dumps(handoff, ensure_ascii=False)}" if handoff else ""
    )

    # Layer 2 RBAC matrix: prune restricted/disallowed tools before binding to LLM
    scoped_tools = filter_tools_by_permission(tools, risk_level, actor_role="patient")

    if has_llm_key():
        try:
            history_msgs = list(state["messages"][-8:])
            handoff_note = (
                f"\n\n[Shared Multi-Agent Handoff Context]: {json.dumps(handoff, ensure_ascii=False)}"
                if handoff
                else ""
            )
            if doctor_note:
                history_msgs.append(HumanMessage(content=f"[医生审核修改意见]：{doctor_note}"))
            messages: list[BaseMessage] = [
                SystemMessage(content=system_prompt + handoff_note)
            ] + history_msgs
            tool_logs: list[dict[str, Any]] = []
            ai: AIMessage = invoke_with_fallback(
                messages,
                temperature=0.2,
                tools=scoped_tools or None,
            )
            for _ in range(3):
                if not ai.tool_calls:
                    break
                messages.append(ai)
                tool_msgs: list[ToolMessage] = []
                for tc in ai.tool_calls:
                    audit = execute_tool_with_audit(
                        tc.get("name", ""),
                        tc.get("args") or {},
                        risk_level,
                    )
                    tool_logs.append(audit.model_dump())
                    tool_msgs.append(
                        ToolMessage(
                            content=audit.result or "",
                            tool_call_id=tc.get("id", ""),
                            name=audit.name,
                        )
                    )
                messages.extend(tool_msgs)
                ai = invoke_with_fallback(
                    messages,
                    temperature=0.2,
                    tools=scoped_tools or None,
                )
            content = ai.content if isinstance(ai.content, str) else str(ai.content)
            handoff_delta = _extract_handoff_from_llm(agent_name, last_human, content, handoff)
            duration_ms = int((time.perf_counter() - t0) * 1000)
            has_tool_error = any(t.get("status") in ("error", "denied") for t in tool_logs)
            return {
                result_key: content,
                "messages": [
                    AIMessage(
                        content=f"【{agent_name}】{content}",
                        additional_kwargs={"internal_worker": True},
                    )
                ],
                "agent_path": [agent_name],
                "handoff_context": handoff_delta,
                "tool_calls_log": tool_logs,
                "steps_log": [
                    {
                        "node": agent_name,
                        "detail": (
                            f"tools={','.join(t['name'] for t in tool_logs) or 'none'}"
                            + (
                                f" | handoff={json.dumps(handoff_delta, ensure_ascii=False)}"
                                if handoff_delta
                                else ""
                            )
                        ),
                        "timestamp": _now_iso(),
                        "input_summary": input_summary,
                        "output_summary": _preview(content, 180),
                        "state_diff": {
                            result_key: _preview(content, 100),
                            "handoff_delta": handoff_delta,
                            "tools": [t["name"] for t in tool_logs],
                        },
                        "duration_ms": duration_ms,
                        "status": "error" if has_tool_error else "ok",
                    }
                ],
            }
        except Exception as e:
            logger.warning("Expert %s LLM failed, falling back to rules: %s", agent_name, e)

    content, tool_logs, handoff_delta = _run_worker_locally(
        agent_name,
        last_human,
        list(state["messages"]),
        risk_level,
        handoff,
        doctor_note,
    )
    duration_ms = int((time.perf_counter() - t0) * 1000)
    has_tool_error = any(t.get("status") in ("error", "denied") for t in tool_logs)
    return {
        result_key: content,
        "messages": [
            AIMessage(
                content=f"【{agent_name}】{content}",
                additional_kwargs={"internal_worker": True},
            )
        ],
        "agent_path": [agent_name],
        "handoff_context": handoff_delta,
        "tool_calls_log": tool_logs,
        "steps_log": [
            {
                "node": agent_name,
                "detail": (
                    f"tools={','.join(t['name'] for t in tool_logs) or 'none'}"
                    + (
                        f" | handoff={json.dumps(handoff_delta, ensure_ascii=False)}"
                        if handoff_delta
                        else ""
                    )
                ),
                "timestamp": _now_iso(),
                "input_summary": input_summary,
                "output_summary": _preview(content, 180),
                "state_diff": {
                    result_key: _preview(content, 100),
                    "handoff_delta": handoff_delta,
                    "tools": [t["name"] for t in tool_logs],
                },
                "duration_ms": duration_ms,
                "status": "error" if has_tool_error else "ok",
            }
        ],
    }


def triage_node(state: HospitalState) -> dict[str, Any]:
    return _run_expert(state, TRIAGE_SYSTEM, TRIAGE_TOOLS, "triage_result", "triage")


def appointment_node(state: HospitalState) -> dict[str, Any]:
    return _run_expert(state, APPOINTMENT_SYSTEM, APPOINTMENT_TOOLS, "appointment_result", "appointment")


def insurance_node(state: HospitalState) -> dict[str, Any]:
    return _run_expert(state, INSURANCE_SYSTEM, INSURANCE_TOOLS, "insurance_result", "insurance")


def drug_node(state: HospitalState) -> dict[str, Any]:
    return _run_expert(state, DRUG_SYSTEM, DRUG_TOOLS, "drug_result", "drug")


def _parse_supervisor_decision(raw_text: str) -> tuple[str, str]:
    raw = (raw_text or "").strip()
    reason = ""
    candidate = raw.lower()
    m = re.search(r"\{.*\}", raw, re.DOTALL)
    if m:
        try:
            obj = json.loads(m.group(0))
            candidate = str(obj.get("next") or "FINISH").strip().lower()
            reason = str(obj.get("reason") or "").strip()
        except Exception:
            pass
    next_ = "FINISH"
    if "finish" in candidate or "结束" in candidate:
        next_ = "FINISH"
    elif "triage" in candidate or "分诊" in candidate:
        next_ = "triage"
    elif "drug" in candidate or "药" in candidate:
        next_ = "drug"
    elif "appoint" in candidate or "预约" in candidate:
        next_ = "appointment"
    elif "insur" in candidate or "保险" in candidate or "医保" in candidate:
        next_ = "insurance"
    return next_, reason


def supervisor_node(state: HospitalState) -> dict[str, Any]:
    t0 = time.perf_counter()
    forced = state.get("force_agent") or ""
    hop_count = int(state.get("hop_count") or 0) + 1
    done_keys = {
        "triage": bool(state.get("triage_result")),
        "appointment": bool(state.get("appointment_result")),
        "drug": bool(state.get("drug_result")),
        "insurance": bool(state.get("insurance_result")),
    }
    done_list = [k for k, v in done_keys.items() if v]
    handoff = state.get("handoff_context") or {}
    sup_input = f"hop={hop_count}, completed={done_list or 'none'}" + (
        f", handoff={json.dumps(handoff, ensure_ascii=False)}" if handoff else ""
    )

    if hop_count > _MAX_SUPERVISOR_HOPS:
        reason = state.get("routing_reason") or "达到最大协同跳数保护阈值，进入汇总输出"
        return {
            "next_agent": "FINISH",
            "hop_count": hop_count,
            "routing_reason": reason,
            "agent_path": ["supervisor"],
            "steps_log": [
                {
                    "node": "supervisor",
                    "detail": f"hop={hop_count} max-hop guard -> FINISH",
                    "timestamp": _now_iso(),
                    "input_summary": sup_input,
                    "output_summary": "触发最大跳数保护 -> FINISH",
                    "state_diff": {"next_agent": "FINISH", "hop_count": hop_count},
                    "duration_ms": int((time.perf_counter() - t0) * 1000),
                    "status": "ok",
                }
            ],
        }

    if forced and forced != "supervisor":
        next_ = "FINISH" if done_keys.get(forced) else forced
        plan = state.get("routing_plan") or [forced]
        reason = state.get("routing_reason") or _describe_routing_plan(plan, forced=forced)
        return {
            "next_agent": next_,
            "hop_count": hop_count,
            "routing_plan": plan,
            "routing_reason": reason,
            "agent_path": ["supervisor"],
            "steps_log": [
                {
                    "node": "supervisor",
                    "detail": f"forced -> {next_}",
                    "timestamp": _now_iso(),
                    "input_summary": sup_input,
                    "output_summary": f"next={next_} | {reason}",
                    "state_diff": {
                        "next_agent": next_,
                        "hop_count": hop_count,
                        "routing_plan": plan,
                    },
                    "duration_ms": int((time.perf_counter() - t0) * 1000),
                    "status": "ok",
                }
            ],
        }

    last_human = next(
        (str(m.content) for m in reversed(state["messages"]) if isinstance(m, HumanMessage)),
        "",
    )
    rule_plan = state.get("routing_plan") or _classify_by_rules(last_human, list(state["messages"]))

    if has_llm_key() and state.get("mode") == "llm":
        try:
            history = "\n".join(f"{m.type}: {str(m.content)[:200]}" for m in state["messages"][-6:])
            existing = [f"{k}: done" for k, v in done_keys.items() if v]
            prompt = (
                f"History:\n{history}\n\n"
                f"Done:\n{chr(10).join(existing) if existing else '(none)'}\n\n"
                f"Handoff:\n{json.dumps(handoff, ensure_ascii=False)}\n\n"
                "Next?"
            )
            resp = invoke_with_fallback(
                [SystemMessage(content=SUPERVISOR_SYSTEM), HumanMessage(content=prompt)],
                temperature=0.0,
            )
            next_, llm_reason = _parse_supervisor_decision(str(resp.content))
            if next_ != "FINISH" and done_keys.get(next_):
                next_ = "FINISH"
            # Enforce dependency: if triage is part of rule_plan and not yet done, run triage before appointment/insurance
            if next_ in ("appointment", "insurance") and "triage" in rule_plan and not done_keys["triage"]:
                next_ = "triage"
                llm_reason = llm_reason or "先完成分诊确认科室，再协同查询预约与医保"
            if next_ == "FINISH" and not any(done_keys.values()):
                next_ = rule_plan[0]
            reason = state.get("routing_reason") or llm_reason or _describe_routing_plan(rule_plan)
            return {
                "next_agent": next_,
                "hop_count": hop_count,
                "routing_plan": rule_plan,
                "routing_reason": reason,
                "agent_path": ["supervisor"],
                "steps_log": [
                    {
                        "node": "supervisor",
                        "detail": f"llm route -> {next_} ({reason})",
                        "timestamp": _now_iso(),
                        "input_summary": sup_input,
                        "output_summary": f"next={next_} | {reason}",
                        "state_diff": {
                            "next_agent": next_,
                            "hop_count": hop_count,
                            "routing_plan": rule_plan,
                        },
                        "duration_ms": int((time.perf_counter() - t0) * 1000),
                        "status": "ok",
                    }
                ],
            }
        except Exception as e:
            logger.warning("Supervisor LLM route failed, falling back to rules: %s", e)

    remaining = [a for a in rule_plan if not done_keys.get(a)]
    next_ = remaining[0] if remaining else "FINISH"
    reason = state.get("routing_reason") or _describe_routing_plan(rule_plan)
    return {
        "next_agent": next_,
        "hop_count": hop_count,
        "routing_plan": rule_plan,
        "routing_reason": reason,
        "agent_path": ["supervisor"],
        "mode": "rule_fallback",
        "steps_log": [
            {
                "node": "supervisor",
                "detail": f"hop={hop_count} route -> {next_} | {reason}",
                "timestamp": _now_iso(),
                "input_summary": sup_input,
                "output_summary": f"next={next_} | {reason}",
                "state_diff": {
                    "next_agent": next_,
                    "hop_count": hop_count,
                    "routing_plan": rule_plan,
                },
                "duration_ms": int((time.perf_counter() - t0) * 1000),
                "status": "ok",
            }
        ],
    }


def final_node(state: HospitalState) -> dict[str, Any]:
    t0 = time.perf_counter()
    parts = []
    if state.get("triage_result"):
        parts.append(f"【分诊建议】\n{state['triage_result']}")
    if state.get("appointment_result"):
        parts.append(f"【预约信息】\n{state['appointment_result']}")
    if state.get("drug_result"):
        parts.append(f"【药品安全】\n{state['drug_result']}")
    if state.get("insurance_result"):
        parts.append(f"【保险说明】\n{state['insurance_result']}")

    draft = "\n\n".join(parts) if parts else "请具体描述您的症状、就诊科室、医保或用药问题。"
    audit = output_audit(draft)
    final = audit["revised"]

    last_human = next(
        (str(m.content) for m in reversed(state["messages"]) if isinstance(m, HumanMessage)),
        "",
    )
    hint = fact_check_hint(last_human, final)
    if hint:
        final += f"\n\n【知识库核验提示】{hint}"

    risk = RiskLevel(state.get("risk_level") or RiskLevel.LOW.value)
    tool_logs = state.get("tool_calls_log") or []
    denied = any(t.get("status") == "denied" for t in tool_logs)
    requires = bool(
        state.get("requires_hitl")
        or denied
        or not audit["safe"]
        or bool(hint)
        or should_escalate_to_hitl(risk, [t.get("name", "") for t in tool_logs])
    )

    settings = get_settings()
    doctor_note = state.get("doctor_revision_note") or ""
    effective_hitl = settings.hitl_enabled and requires and not doctor_note
    hitl_token = state.get("hitl_token")
    if effective_hitl and not hitl_token:
        hitl_token = f"hitl-{uuid.uuid4().hex[:12]}"

    duration_ms = int((time.perf_counter() - t0) * 1000)
    return {
        "final_reply": final,
        "messages": [AIMessage(content=final)],
        "output_safe": audit["safe"],
        "output_reason": audit["reason"],
        "guard_llm_checked": bool(audit.get("guard_llm_checked")),
        "fact_check_hint": hint,
        "requires_hitl": effective_hitl,
        "hitl_token": hitl_token,
        "agent_path": ["final"],
        "steps_log": [
            {
                "node": "output_audit",
                "detail": f"safe={audit['safe']}, guard_llm={bool(audit.get('guard_llm_checked'))}",
                "timestamp": _now_iso(),
                "input_summary": f"汇总 {len(parts)} 个专家结果（{len(draft)} 字符）",
                "output_summary": (
                    f"输出安全={audit['safe']}"
                    + (f" · RAG核验提示={hint}" if hint else " · RAG一致性通过")
                ),
                "state_diff": {
                    "output_safe": audit["safe"],
                    "guard_llm_checked": bool(audit.get("guard_llm_checked")),
                    "fact_check_hint": hint,
                },
                "duration_ms": duration_ms,
                "status": "ok" if audit["safe"] else "blocked",
            },
            {
                "node": "final",
                "detail": f"hitl={effective_hitl}",
                "timestamp": _now_iso(),
                "input_summary": f"risk={risk.value}, tool_calls={len(tool_logs)}",
                "output_summary": _preview(final, 180),
                "state_diff": {
                    "requires_hitl": effective_hitl,
                    "hitl_token": hitl_token,
                    "final_length": len(final),
                },
                "duration_ms": duration_ms,
                "status": "hitl" if effective_hitl else "ok",
            },
        ],
    }


def route_after_supervisor(state: HospitalState) -> Literal["triage", "appointment", "insurance", "drug", "final"]:
    n = state.get("next_agent", "FINISH")
    if n in ("triage", "appointment", "insurance", "drug"):
        return n  # type: ignore[return-value]
    return "final"


def build_hospital_graph():
    workflow = StateGraph(HospitalState)
    workflow.add_node("supervisor", supervisor_node)
    workflow.add_node("triage", triage_node)
    workflow.add_node("appointment", appointment_node)
    workflow.add_node("insurance", insurance_node)
    workflow.add_node("drug", drug_node)
    workflow.add_node("final", final_node)
    workflow.add_edge(START, "supervisor")
    workflow.add_conditional_edges("supervisor", route_after_supervisor)
    workflow.add_edge("triage", "supervisor")
    workflow.add_edge("appointment", "supervisor")
    workflow.add_edge("insurance", "supervisor")
    workflow.add_edge("drug", "supervisor")
    workflow.add_edge("final", END)
    return workflow.compile(checkpointer=get_checkpointer())


_graph = None


def get_hospital_graph():
    global _graph
    if _graph is None:
        _graph = build_hospital_graph()
    return _graph


def get_mermaid_graph() -> str:
    try:
        return get_hospital_graph().get_graph().draw_mermaid()
    except Exception:
        return """flowchart TD
  START([用户输入 + PII脱敏]) --> GUARD[Layer 1: 注入防护 & 危机拦截]
  GUARD --> SUP{Supervisor 调度中心}
  SUP -->|1. 分诊| TRIAGE[分诊专家]
  SUP -->|2. 预约| APPT[预约专家]
  SUP -->|3. 药品| DRUG[药品安全专家]
  SUP -->|4. 医保| INS[保险专家]
  TRIAGE -->|Handoff: 科室/急迫度| SUP
  APPT -->|Handoff: 科室承接| SUP
  DRUG -->|Handoff: 风险标记| SUP
  INS --> SUP
  SUP -->|FINISH| FINAL[Layer 3/4/5 语义审计+RAG核验+HITL] --> END([输出])"""


def _prepare_initial_state(
    *,
    message: str,
    force_agent: str | None,
    doctor_revision_note: str | None,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    t0 = time.perf_counter()
    guard = input_guardrail(message)
    redacted = redact_pii(message)
    safe_message = redacted.redacted_text
    input_step = {
        "node": "input_guardrail",
        "detail": (
            f"risk={guard['risk_level'].value}, allowed={guard['allowed']}, "
            f"pii_masked={redacted.count}"
        ),
        "timestamp": _now_iso(),
        "input_summary": _preview(safe_message, 160),
        "output_summary": (
            f"拦截：{guard.get('reason')}"
            if not guard["allowed"]
            else f"放行（risk={guard['risk_level'].value}，PII 脱敏 {redacted.count} 处）"
        ),
        "state_diff": {
            "risk_level": guard["risk_level"].value,
            "allowed": guard["allowed"],
            "pii_redacted_count": redacted.count,
            "pii_categories": redacted.categories,
            "prompt_injection_blocked": bool(guard.get("injection_blocked")),
        },
        "duration_ms": int((time.perf_counter() - t0) * 1000),
        "status": "blocked" if not guard["allowed"] else "ok",
    }

    if not guard["allowed"]:
        blocked_payload = {
            "reply": guard["reply"],
            "agent_path": ["input_guardrail"],
            "risk_level": guard["risk_level"].value,
            "requires_hitl": False,
            "hitl_token": None,
            "tool_calls": [],
            "guardrails": GuardrailSummary(
                input_risk=guard["risk_level"],
                input_reason=guard["reason"],
                output_safe=True,
                hitl_escalated=False,
                pii_redacted_count=redacted.count,
                pii_categories=redacted.categories,
                prompt_injection_blocked=bool(guard.get("injection_blocked")),
                guard_llm_checked=False,
            ),
            "steps": [TraceStep(**input_step)],
            "mode": "rule_fallback",
            "routing_reason": "输入安全护栏拦截，未进入专家调度",
            "handoff_summary": {},
        }
        return {}, blocked_payload

    risk_level: RiskLevel = guard["risk_level"]
    requires_hitl = guard.get("requires_hitl", False)
    mode = "llm" if has_llm_key() else "rule_fallback"

    initial: HospitalState = {
        "messages": [HumanMessage(content=safe_message)],
        "next_agent": "",
        "force_agent": force_agent or "",
        "doctor_revision_note": doctor_revision_note or "",
        "agent_path": ["__RESET__"],
        "handoff_context": {},
        "routing_plan": [],
        "routing_reason": "",
        "hop_count": 0,
        "triage_result": "",
        "appointment_result": "",
        "insurance_result": "",
        "drug_result": "",
        "risk_level": risk_level.value,
        "input_reason": guard.get("reason"),
        "pii_redacted_count": redacted.count,
        "pii_categories": redacted.categories,
        "prompt_injection_blocked": False,
        "output_safe": True,
        "output_reason": None,
        "guard_llm_checked": False,
        "fact_check_hint": None,
        "requires_hitl": requires_hitl,
        "hitl_token": None,
        "final_reply": "",
        "tool_calls_log": [{"__reset__": True}],
        "steps_log": [{"__reset__": True}, input_step],
        "mode": mode,
    }
    return initial, None


def run_hospital_agent(
    message: str,
    session_id: str,
    force_agent: str | None = None,
    doctor_revision_note: str | None = None,
) -> dict[str, Any]:
    initial, blocked = _prepare_initial_state(
        message=message,
        force_agent=force_agent,
        doctor_revision_note=doctor_revision_note,
    )
    if blocked is not None:
        return {"session_id": session_id, **blocked}

    graph = get_hospital_graph()
    config = {"configurable": {"thread_id": session_id}}
    result = graph.invoke(initial, config=config)

    risk_level = RiskLevel(result.get("risk_level") or initial["risk_level"])
    clean_agent_path = [a for a in result.get("agent_path", []) if not _is_reset_marker(a)]
    clean_tool_calls = [t for t in result.get("tool_calls_log", []) if not _is_reset_marker(t)]
    clean_steps = [s for s in result.get("steps_log", []) if not _is_reset_marker(s)]
    tool_calls = [
        ToolCallInfo(
            name=t.get("name", ""),
            args=t.get("args") or {},
            result=t.get("result"),
            duration_ms=t.get("duration_ms"),
            status=t.get("status", "ok"),
        )
        for t in clean_tool_calls
    ]
    steps = [TraceStep(**s) for s in clean_steps]
    guardrails_summary = GuardrailSummary(
        input_risk=risk_level,
        input_reason=result.get("input_reason"),
        output_safe=bool(result.get("output_safe", True)),
        output_reason=result.get("output_reason"),
        fact_check_hint=result.get("fact_check_hint"),
        hitl_escalated=bool(result.get("requires_hitl", False)),
        pii_redacted_count=int(result.get("pii_redacted_count") or 0),
        pii_categories=list(result.get("pii_categories") or []),
        prompt_injection_blocked=bool(result.get("prompt_injection_blocked")),
        guard_llm_checked=bool(result.get("guard_llm_checked")),
    )

    return {
        "reply": result.get("final_reply")
        or (result["messages"][-1].content if result.get("messages") else ""),
        "session_id": session_id,
        "agent_path": clean_agent_path,
        "risk_level": risk_level.value,
        "requires_hitl": result.get("requires_hitl", False),
        "hitl_token": result.get("hitl_token"),
        "tool_calls": tool_calls,
        "guardrails": guardrails_summary,
        "steps": steps,
        "mode": result.get("mode", initial["mode"]),
        "routing_reason": result.get("routing_reason"),
        "handoff_summary": result.get("handoff_context") or {},
    }


_STAGE_LABELS: dict[str, str] = {
    "input_guardrail": "Layer 1 安全护栏与 PII 隐私脱敏…",
    "supervisor": "Supervisor 正在识别意图并协同调度专家…",
    "triage": "分诊专家正在评估症状、急迫度与推荐科室…",
    "appointment": "预约专家正在承接分诊科室检索排班与号源…",
    "insurance": "保险专家正在关联就诊科室核对医保报销政策…",
    "drug": "药品安全专家正在核查药物相互作用…",
    "final": "Layer 3-5 独立输出审计、RAG核验与 HITL 复核…",
}


def stream_hospital_agent(
    message: str,
    session_id: str,
    force_agent: str | None = None,
    doctor_revision_note: str | None = None,
) -> Generator[dict[str, Any], None, None]:
    """Stream LangGraph node progress events followed by a final ChatResponse-compatible payload."""
    yield {
        "event": "stage",
        "data": {"node": "input_guardrail", "label": _STAGE_LABELS["input_guardrail"]},
    }

    initial, blocked = _prepare_initial_state(
        message=message,
        force_agent=force_agent,
        doctor_revision_note=doctor_revision_note,
    )
    if blocked is not None:
        yield {
            "event": "final",
            "data": {"session_id": session_id, **blocked},
        }
        return

    graph = get_hospital_graph()
    config = {"configurable": {"thread_id": session_id}}

    agent_path: list[str] = []
    tool_calls_raw: list[dict[str, Any]] = []
    steps_raw: list[dict[str, Any]] = [
        s for s in initial["steps_log"] if not _is_reset_marker(s)
    ]
    merged: dict[str, Any] = dict(initial)

    for chunk in graph.stream(initial, config=config, stream_mode="updates"):
        for node_name, update in chunk.items():
            if not isinstance(update, dict):
                continue
            label = _STAGE_LABELS.get(node_name, f"正在执行 {node_name}…")
            yield {
                "event": "stage",
                "data": {
                    "node": node_name,
                    "label": label,
                    "next_agent": update.get("next_agent"),
                },
            }
            if update.get("agent_path"):
                agent_path.extend(
                    a for a in update["agent_path"] if not _is_reset_marker(a)
                )
            if update.get("handoff_context"):
                merged["handoff_context"] = _merge_handoff(
                    merged.get("handoff_context"),
                    update["handoff_context"],
                )
            if update.get("tool_calls_log"):
                for tc in update["tool_calls_log"]:
                    if _is_reset_marker(tc):
                        continue
                    tool_calls_raw.append(tc)
                    yield {"event": "tool_call", "data": tc}
            if update.get("steps_log"):
                steps_raw.extend(
                    s for s in update["steps_log"] if not _is_reset_marker(s)
                )
            for k, v in update.items():
                if k not in ("messages", "agent_path", "handoff_context", "tool_calls_log", "steps_log"):
                    merged[k] = v

    risk_level = RiskLevel(merged.get("risk_level") or initial["risk_level"])
    tool_calls = [
        ToolCallInfo(
            name=t.get("name", ""),
            args=t.get("args") or {},
            result=t.get("result"),
            duration_ms=t.get("duration_ms"),
            status=t.get("status", "ok"),
        )
        for t in tool_calls_raw
        if not _is_reset_marker(t)
    ]
    steps = [TraceStep(**s) for s in steps_raw if not _is_reset_marker(s)]
    guardrails_summary = GuardrailSummary(
        input_risk=risk_level,
        input_reason=merged.get("input_reason"),
        output_safe=bool(merged.get("output_safe", True)),
        output_reason=merged.get("output_reason"),
        fact_check_hint=merged.get("fact_check_hint"),
        hitl_escalated=bool(merged.get("requires_hitl", False)),
        pii_redacted_count=int(merged.get("pii_redacted_count") or 0),
        pii_categories=list(merged.get("pii_categories") or []),
        prompt_injection_blocked=bool(merged.get("prompt_injection_blocked")),
        guard_llm_checked=bool(merged.get("guard_llm_checked")),
    )

    yield {
        "event": "final",
        "data": {
            "reply": merged.get("final_reply") or "请具体描述您的症状、就诊科室、医保或用药问题。",
            "session_id": session_id,
            "agent_path": agent_path,
            "risk_level": risk_level.value,
            "requires_hitl": merged.get("requires_hitl", False),
            "hitl_token": merged.get("hitl_token"),
            "tool_calls": tool_calls,
            "guardrails": guardrails_summary,
            "steps": steps,
            "mode": merged.get("mode", initial["mode"]),
            "routing_reason": merged.get("routing_reason"),
            "handoff_summary": merged.get("handoff_context") or {},
        },
    }
