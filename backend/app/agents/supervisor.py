"""Multi-agent Supervisor + expert workers — LangGraph StateGraph + deterministic fallback."""
from __future__ import annotations

import logging
import operator
import re
import uuid
from datetime import datetime, timezone
from typing import Annotated, Any, Generator, Literal, TypedDict

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import BaseTool
from langgraph.graph import END, START, StateGraph

from app.agents.checkpointer import get_checkpointer
from app.agents.guardrails import (
    fact_check_hint,
    input_guardrail,
    output_audit,
    should_escalate_to_hitl,
)
from app.agents.llm import has_llm_key, invoke_with_fallback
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


class HospitalState(TypedDict):
    messages: Annotated[list[BaseMessage], operator.add]
    next_agent: str
    force_agent: str
    doctor_revision_note: str
    agent_path: Annotated[list[str], operator.add]
    triage_result: str
    appointment_result: str
    insurance_result: str
    drug_result: str
    risk_level: str
    input_reason: str | None
    output_safe: bool
    output_reason: str | None
    fact_check_hint: str | None
    requires_hitl: bool
    hitl_token: str | None
    final_reply: str
    tool_calls_log: Annotated[list[dict[str, Any]], operator.add]
    steps_log: Annotated[list[dict[str, str]], operator.add]
    mode: str


TRIAGE_SYSTEM = "You are the triage expert. Analyze symptoms, suggest department. Always use tools. No definitive diagnosis. Chinese replies."
APPOINTMENT_SYSTEM = "You are the appointment expert. Query slots or doctor schedules with tools. Chinese replies."
INSURANCE_SYSTEM = "You are the insurance expert. Answer reimbursement questions with tools. Chinese replies."
DRUG_SYSTEM = "You are the drug safety expert. Always use interaction tools. Never prescribe. Chinese replies."
SUPERVISOR_SYSTEM = """You are the hospital workbench Supervisor.
Inspect conversation history and completed experts, then return ONLY one word:
triage / appointment / insurance / drug / FINISH"""


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _infer_department_from_messages(message: str, messages: list[BaseMessage]) -> str:
    departments = ["神经内科", "心内科", "消化内科", "急诊", "普通内科"]
    for d in departments:
        if d in message:
            return d
    for m in reversed(messages):
        content = str(getattr(m, "content", ""))
        for d in departments:
            if d in content:
                return d
    return "神经内科"


def _classify_by_rules(message: str, messages: list[BaseMessage]) -> list[str]:
    agents: list[str] = []
    if re.search(r"阿司匹林|华法林|布洛芬|二甲双胍|造影剂|头孢|酒精|药|相互作用|一起吃|同服|处方|开点|开药", message):
        agents.append("drug")
    if re.search(r"头痛|头疼|发烧|低烧|发热|症状|哪个科|挂什么科|看什么科|胸痛|胸闷|心悸|腹痛|咳嗽|不舒服", message):
        agents.append("triage")
    if re.search(r"想挂|挂.{0,6}科|预约|挂号|号源|有没有号|几点|门诊|排班|出诊|坐诊|张敏|李明|王华|陈静|这个科|那个科", message):
        agents.append("appointment")
    if re.search(r"医保|保险|报销|结算|自费|统筹", message):
        agents.append("insurance")

    if not agents and messages:
        last_text = str(getattr(messages[-1], "content", ""))
        if re.search(r"排班|医生|几点|号", message):
            agents.append("appointment")
        elif "药" in last_text:
            agents.append("drug")

    return agents or ["triage"]


def _run_worker_locally(
    agent: str,
    message: str,
    messages: list[BaseMessage],
    risk_level: RiskLevel,
    doctor_note: str = "",
) -> tuple[str, list[dict[str, Any]]]:
    tool_logs: list[dict[str, Any]] = []

    if agent == "drug":
        known = ["阿司匹林", "华法林", "布洛芬", "二甲双胍", "造影剂", "头孢", "酒精"]
        found = [d for d in known if d in message]
        if len(found) >= 2:
            tc = execute_tool_with_audit(
                "check_drug_interaction",
                {"drug_a": found[0], "drug_b": found[1]},
                risk_level,
            )
            tool_logs.append(tc.model_dump())
            reply = f"针对「{found[0]}」与「${found[1]}」的用药安全核查结果：\n{tc.result}\n请勿自行调整抗凝或处方用药剂量，具体方案需由执业医师或临床药师评估。".replace("${", "{")
        else:
            tc = execute_tool_with_audit("medical_knowledge_search", {"query": message}, risk_level)
            tool_logs.append(tc.model_dump())
            reply = f"药品安全提示：处方药及联合用药需由执业医师面诊开具与评估。\n\n知识库检索参考：\n{tc.result}"
            if doctor_note:
                reply += f"\n\n【结合医生修订要求】{doctor_note}（已补充提示线下复查相关指标及遵医嘱调整用药）"
                return reply, tool_logs
        if doctor_note:
            reply += f"\n\n【结合医生修订要求】{doctor_note}"
        return reply, tool_logs

    if agent == "triage":
        tc = execute_tool_with_audit("search_symptom_guide", {"symptoms": message}, risk_level)
        tool_logs.append(tc.model_dump())
        dept = "普通内科"
        if re.search(r"头痛|头疼|头晕|麻木", message):
            dept = "神经内科（若突发剧烈头痛或高热不退，请前往急诊科）"
        elif re.search(r"胸闷|胸痛|心悸|心跳", message):
            dept = "心内科（如伴压榨性胸痛或呼吸困难，请立即前往急诊）"
        elif re.search(r"腹痛|肚子痛|呕血|黑便", message):
            dept = "消化内科（如剧烈持续腹痛，请前往急诊科）"
        elif re.search(r"发烧|低烧|发热|咳嗽", message):
            dept = "普通内科 / 发热门诊"
        reply = f"根据您描述的情况，建议优先就诊科室：**{dept}**。\n\n{tc.result}\n\n如症状持续加重、持续高热超过3天或出现警示症状，请及时就医。"
        if doctor_note:
            reply += f"\n\n【结合医生修订要求】{doctor_note}"
        return reply, tool_logs

    if agent == "appointment":
        dept = _infer_department_from_messages(message, messages)
        doc_name = next((n for n in ["张敏", "李明", "王华", "陈静"] if n in message), None)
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
        reply = f"为您查询到「{dept}」相关预约与排班信息：\n{details}\n\n预约门诊请提前准备好患者 ID（就诊卡号）、就诊科室及期望就诊时段。"
        if doctor_note:
            reply += f"\n\n【结合医生修订要求】{doctor_note}"
        return reply, tool_logs

    ins_type = "居民医保" if "居民医保" in message else "职工医保"
    tc_ins = execute_tool_with_audit(
        "check_insurance_coverage",
        {"service": message, "insurance_type": ins_type},
        risk_level,
    )
    tool_logs.append(tc_ins.model_dump())
    ratio = "城乡居民医保普通门诊报销比例通常为 50%–70%" if ins_type == "居民医保" else "职工医保普通门诊统筹报销比例通常为 70%–90%"
    reply = f"{ins_type}门诊报销参考说明：\n在定点医疗机构就诊，{ratio}（不同级别医院及起付线略有差异）。\n\n{tc_ins.result}"
    if doctor_note:
        reply += f"\n\n【结合医生修订要求】{doctor_note}"
    return reply, tool_logs


def _run_expert(
    state: HospitalState,
    system_prompt: str,
    tools: list[BaseTool],
    result_key: str,
    agent_name: str,
) -> dict[str, Any]:
    risk_level = RiskLevel(state.get("risk_level") or RiskLevel.LOW.value)
    last_human = next(
        (str(m.content) for m in reversed(state["messages"]) if isinstance(m, HumanMessage)),
        "",
    )
    doctor_note = state.get("doctor_revision_note") or ""

    if has_llm_key():
        try:
            history_msgs = list(state["messages"][-8:])
            if doctor_note:
                history_msgs.append(HumanMessage(content=f"[医生审核修改意见]：{doctor_note}"))
            messages: list[BaseMessage] = [SystemMessage(content=system_prompt)] + history_msgs
            tool_logs: list[dict[str, Any]] = []
            ai: AIMessage = invoke_with_fallback(messages, temperature=0.2, tools=tools)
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
                ai = invoke_with_fallback(messages, temperature=0.2, tools=tools)
            content = ai.content if isinstance(ai.content, str) else str(ai.content)
            return {
                result_key: content,
                "messages": [
                    AIMessage(
                        content=f"【{agent_name}】{content}",
                        additional_kwargs={"internal_worker": True},
                    )
                ],
                "agent_path": [agent_name],
                "tool_calls_log": tool_logs,
                "steps_log": [{"node": agent_name, "detail": f"tools={','.join(t['name'] for t in tool_logs) or 'none'}", "timestamp": _now_iso()}],
            }
        except Exception as e:
            logger.warning("Expert %s LLM failed, falling back to rules: %s", agent_name, e)

    content, tool_logs = _run_worker_locally(
        agent_name,
        last_human,
        list(state["messages"]),
        risk_level,
        doctor_note,
    )
    return {
        result_key: content,
        "messages": [
            AIMessage(
                content=f"【{agent_name}】{content}",
                additional_kwargs={"internal_worker": True},
            )
        ],
        "agent_path": [agent_name],
        "tool_calls_log": tool_logs,
        "steps_log": [{"node": agent_name, "detail": f"tools={','.join(t['name'] for t in tool_logs) or 'none'}", "timestamp": _now_iso()}],
    }


def triage_node(state: HospitalState) -> dict[str, Any]:
    return _run_expert(state, TRIAGE_SYSTEM, TRIAGE_TOOLS, "triage_result", "triage")


def appointment_node(state: HospitalState) -> dict[str, Any]:
    return _run_expert(state, APPOINTMENT_SYSTEM, APPOINTMENT_TOOLS, "appointment_result", "appointment")


def insurance_node(state: HospitalState) -> dict[str, Any]:
    return _run_expert(state, INSURANCE_SYSTEM, INSURANCE_TOOLS, "insurance_result", "insurance")


def drug_node(state: HospitalState) -> dict[str, Any]:
    return _run_expert(state, DRUG_SYSTEM, DRUG_TOOLS, "drug_result", "drug")


def supervisor_node(state: HospitalState) -> dict[str, Any]:
    forced = state.get("force_agent") or ""
    done_keys = {
        "triage": bool(state.get("triage_result")),
        "appointment": bool(state.get("appointment_result")),
        "insurance": bool(state.get("insurance_result")),
        "drug": bool(state.get("drug_result")),
    }
    if forced and forced != "supervisor":
        next_ = "FINISH" if done_keys.get(forced) else forced
        return {
            "next_agent": next_,
            "agent_path": ["supervisor"],
            "steps_log": [{"node": "supervisor", "detail": f"forced -> {next_}", "timestamp": _now_iso()}],
        }

    last_human = next(
        (str(m.content) for m in reversed(state["messages"]) if isinstance(m, HumanMessage)),
        "",
    )

    if has_llm_key() and state.get("mode") == "llm":
        try:
            history = "\n".join(f"{m.type}: {str(m.content)[:200]}" for m in state["messages"][-6:])
            existing = [f"{k}: done" for k, v in done_keys.items() if v]
            prompt = f"History:\n{history}\n\nDone:\n{chr(10).join(existing) if existing else '(none)'}\n\nNext (one word)?"
            resp = invoke_with_fallback(
                [SystemMessage(content=SUPERVISOR_SYSTEM), HumanMessage(content=prompt)],
                temperature=0.0,
            )
            raw = (str(resp.content) or "").strip().lower()
            next_ = "FINISH"
            if "finish" in raw or "结束" in raw:
                next_ = "FINISH"
            elif "triage" in raw or "分诊" in raw:
                next_ = "triage"
            elif "appoint" in raw or "预约" in raw:
                next_ = "appointment"
            elif "insur" in raw or "保险" in raw or "医保" in raw:
                next_ = "insurance"
            elif "drug" in raw or "药" in raw:
                next_ = "drug"
            if next_ != "FINISH" and done_keys.get(next_):
                next_ = "FINISH"
            if next_ == "FINISH" and not any(done_keys.values()):
                next_ = _classify_by_rules(last_human, list(state["messages"]))[0]
            return {
                "next_agent": next_,
                "agent_path": ["supervisor"],
                "steps_log": [{"node": "supervisor", "detail": f"llm route -> {next_}", "timestamp": _now_iso()}],
            }
        except Exception as e:
            logger.warning("Supervisor LLM route failed, falling back to rules: %s", e)

    rule_agents = [a for a in _classify_by_rules(last_human, list(state["messages"])) if not done_keys.get(a)]
    next_ = rule_agents[0] if rule_agents else "FINISH"
    return {
        "next_agent": next_,
        "agent_path": ["supervisor"],
        "mode": "rule_fallback",
        "steps_log": [{"node": "supervisor", "detail": f"rule route -> {next_}", "timestamp": _now_iso()}],
    }


def final_node(state: HospitalState) -> dict[str, Any]:
    parts = []
    if state.get("triage_result"):
        parts.append(f"【分诊建议】\n{state['triage_result']}")
    if state.get("drug_result"):
        parts.append(f"【药品安全】\n{state['drug_result']}")
    if state.get("appointment_result"):
        parts.append(f"【预约信息】\n{state['appointment_result']}")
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

    return {
        "final_reply": final,
        "messages": [AIMessage(content=final)],
        "output_safe": audit["safe"],
        "output_reason": audit["reason"],
        "fact_check_hint": hint,
        "requires_hitl": effective_hitl,
        "hitl_token": hitl_token,
        "agent_path": ["final"],
        "steps_log": [
            {"node": "output_audit", "detail": f"safe={audit['safe']}", "timestamp": _now_iso()},
            {"node": "final", "detail": f"hitl={effective_hitl}", "timestamp": _now_iso()},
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
  START([用户输入]) --> SUP{Supervisor}
  SUP -->|triage| TRIAGE[分诊专家]
  SUP -->|appointment| APPT[预约专家]
  SUP -->|insurance| INS[保险专家]
  SUP -->|drug| DRUG[药品安全专家]
  TRIAGE --> SUP
  APPT --> SUP
  INS --> SUP
  DRUG --> SUP
  SUP -->|FINISH| FINAL[5层审计 + HITL] --> END([输出])"""


def run_hospital_agent(
    message: str,
    session_id: str,
    force_agent: str | None = None,
    doctor_revision_note: str | None = None,
) -> dict[str, Any]:
    guard = input_guardrail(message)
    input_step = {
        "node": "input_guardrail",
        "detail": f"risk={guard['risk_level'].value}, allowed={guard['allowed']}",
        "timestamp": _now_iso(),
    }
    if not guard["allowed"]:
        return {
            "reply": guard["reply"],
            "session_id": session_id,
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
            ),
            "steps": [TraceStep(**input_step)],
            "mode": "rule_fallback",
        }

    risk_level: RiskLevel = guard["risk_level"]
    requires_hitl = guard.get("requires_hitl", False)
    graph = get_hospital_graph()
    config = {"configurable": {"thread_id": session_id}}
    mode = "llm" if has_llm_key() else "rule_fallback"

    initial: HospitalState = {
        "messages": [HumanMessage(content=message)],
        "next_agent": "",
        "force_agent": force_agent or "",
        "doctor_revision_note": doctor_revision_note or "",
        "agent_path": [],
        "triage_result": "",
        "appointment_result": "",
        "insurance_result": "",
        "drug_result": "",
        "risk_level": risk_level.value,
        "input_reason": guard.get("reason"),
        "output_safe": True,
        "output_reason": None,
        "fact_check_hint": None,
        "requires_hitl": requires_hitl,
        "hitl_token": None,
        "final_reply": "",
        "tool_calls_log": [],
        "steps_log": [input_step],
        "mode": mode,
    }
    result = graph.invoke(initial, config=config)

    tool_calls = [
        ToolCallInfo(
            name=t.get("name", ""),
            args=t.get("args") or {},
            result=t.get("result"),
            duration_ms=t.get("duration_ms"),
            status=t.get("status", "ok"),
        )
        for t in result.get("tool_calls_log", [])
    ]
    steps = [TraceStep(**s) for s in result.get("steps_log", [])]
    guardrails_summary = GuardrailSummary(
        input_risk=risk_level,
        input_reason=result.get("input_reason"),
        output_safe=bool(result.get("output_safe", True)),
        output_reason=result.get("output_reason"),
        fact_check_hint=result.get("fact_check_hint"),
        hitl_escalated=bool(result.get("requires_hitl", False)),
    )

    return {
        "reply": result.get("final_reply")
        or (result["messages"][-1].content if result.get("messages") else ""),
        "session_id": session_id,
        "agent_path": result.get("agent_path", []),
        "risk_level": result.get("risk_level", risk_level.value),
        "requires_hitl": result.get("requires_hitl", False),
        "hitl_token": result.get("hitl_token"),
        "tool_calls": tool_calls,
        "guardrails": guardrails_summary,
        "steps": steps,
        "mode": result.get("mode", mode),
    }


_STAGE_LABELS: dict[str, str] = {
    "input_guardrail": "输入护栏安全校验…",
    "supervisor": "Supervisor 正在识别意图并调度专家…",
    "triage": "分诊专家正在评估症状与科室…",
    "appointment": "预约专家正在检索医生排班与号源…",
    "insurance": "保险专家正在核对医保报销政策…",
    "drug": "药品安全专家正在核查药物相互作用…",
    "final": "5层输出安全审计与 HITL 风险复核…",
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

    guard = input_guardrail(message)
    input_step = {
        "node": "input_guardrail",
        "detail": f"risk={guard['risk_level'].value}, allowed={guard['allowed']}",
        "timestamp": _now_iso(),
    }
    if not guard["allowed"]:
        yield {
            "event": "final",
            "data": {
                "reply": guard["reply"],
                "session_id": session_id,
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
                ),
                "steps": [TraceStep(**input_step)],
                "mode": "rule_fallback",
            },
        }
        return

    risk_level: RiskLevel = guard["risk_level"]
    requires_hitl = guard.get("requires_hitl", False)
    graph = get_hospital_graph()
    config = {"configurable": {"thread_id": session_id}}
    mode = "llm" if has_llm_key() else "rule_fallback"

    initial: HospitalState = {
        "messages": [HumanMessage(content=message)],
        "next_agent": "",
        "force_agent": force_agent or "",
        "doctor_revision_note": doctor_revision_note or "",
        "agent_path": [],
        "triage_result": "",
        "appointment_result": "",
        "insurance_result": "",
        "drug_result": "",
        "risk_level": risk_level.value,
        "input_reason": guard.get("reason"),
        "output_safe": True,
        "output_reason": None,
        "fact_check_hint": None,
        "requires_hitl": requires_hitl,
        "hitl_token": None,
        "final_reply": "",
        "tool_calls_log": [],
        "steps_log": [input_step],
        "mode": mode,
    }

    agent_path: list[str] = []
    tool_calls_raw: list[dict[str, Any]] = []
    steps_raw: list[dict[str, str]] = [input_step]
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
                agent_path.extend(update["agent_path"])
            if update.get("tool_calls_log"):
                for tc in update["tool_calls_log"]:
                    tool_calls_raw.append(tc)
                    yield {"event": "tool_call", "data": tc}
            if update.get("steps_log"):
                steps_raw.extend(update["steps_log"])
            for k, v in update.items():
                if k not in ("messages", "agent_path", "tool_calls_log", "steps_log"):
                    merged[k] = v

    tool_calls = [
        ToolCallInfo(
            name=t.get("name", ""),
            args=t.get("args") or {},
            result=t.get("result"),
            duration_ms=t.get("duration_ms"),
            status=t.get("status", "ok"),
        )
        for t in tool_calls_raw
    ]
    steps = [TraceStep(**s) for s in steps_raw]
    guardrails_summary = GuardrailSummary(
        input_risk=risk_level,
        input_reason=merged.get("input_reason"),
        output_safe=bool(merged.get("output_safe", True)),
        output_reason=merged.get("output_reason"),
        fact_check_hint=merged.get("fact_check_hint"),
        hitl_escalated=bool(merged.get("requires_hitl", False)),
    )

    yield {
        "event": "final",
        "data": {
            "reply": merged.get("final_reply") or "请具体描述您的症状、就诊科室、医保或用药问题。",
            "session_id": session_id,
            "agent_path": agent_path,
            "risk_level": merged.get("risk_level", risk_level.value),
            "requires_hitl": merged.get("requires_hitl", False),
            "hitl_token": merged.get("hitl_token"),
            "tool_calls": tool_calls,
            "guardrails": guardrails_summary,
            "steps": steps,
            "mode": merged.get("mode", mode),
        },
    }
