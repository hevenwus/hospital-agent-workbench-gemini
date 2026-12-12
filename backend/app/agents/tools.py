"""Medical tools + audited execution wrapper (Day 2 + Day 5 Layer 2)."""
from __future__ import annotations

import time
from typing import Any

from langchain_core.tools import tool

from app.agents.guardrails import tool_permission_check
from app.agents.rag import get_knowledge_store
from app.models.schemas import RiskLevel, ToolCallInfo

_MOCK_SLOTS: dict[str, list[str]] = {
    "神经内科": ["2026-12-11 09:00", "2026-12-11 14:30", "2026-12-12 10:00"],
    "心内科": ["2026-12-11 08:30", "2026-12-11 15:00", "2026-12-12 09:30"],
    "急诊": ["随时可挂号（24小时开放）"],
    "普通内科": ["2026-12-11 09:30", "2026-12-11 11:00", "2026-12-12 09:00"],
    "消化内科": ["2026-12-11 10:30", "2026-12-12 14:00"],
}

_MOCK_DOCTOR_SCHEDULES = [
    {"name": "张敏", "title": "主任医师", "department": "神经内科", "schedule": "周三上午 08:00-12:00、周五全天 08:00-17:00"},
    {"name": "李明", "title": "副主任医师", "department": "心内科", "schedule": "周一全天 08:00-17:00、周四上午 08:00-12:00"},
    {"name": "王华", "title": "主治医师", "department": "普通内科", "schedule": "周一至周五上午 08:00-12:00"},
    {"name": "陈静", "title": "副主任医师", "department": "消化内科", "schedule": "周二全天 08:00-17:00、周六上午 08:30-11:30"},
]

_MOCK_DRUG_INTERACTIONS = {
    frozenset(["阿司匹林", "华法林"]): "高风险：联用显著增加出血风险，禁止常规联用。",
    frozenset(["布洛芬", "阿司匹林"]): "中风险：可能削弱阿司匹林心血管保护作用，建议间隔服用并遵医嘱。",
    frozenset(["二甲双胍", "造影剂"]): "高风险：造影前后需停用二甲双胍，防止乳酸酸中毒。",
    frozenset(["头孢", "酒精"]): "高风险：头孢类抗生素与酒精同服可引发双硫仑样反应，服药及停药7天内严禁饮酒。",
}


@tool
def check_drug_interaction(drug_a: str, drug_b: str) -> str:
    """检查两种药品之间是否存在已知相互作用。"""
    a, b = drug_a.strip(), drug_b.strip()
    for pair, msg in _MOCK_DRUG_INTERACTIONS.items():
        d1, d2 = tuple(pair)
        if (d1 in a and d2 in b) or (d2 in a and d1 in b):
            return msg
    store = get_knowledge_store()
    ctx = store.as_context(f"{a} {b} 相互作用")
    return f"知识库检索结果：\n{ctx}\n\n（如无明确高风险记录，仍建议咨询药师或医生）"


@tool
def search_symptom_guide(symptoms: str) -> str:
    """根据症状描述检索分诊与就诊建议指南。"""
    store = get_knowledge_store()
    ctx = store.as_context(symptoms)
    return f"症状相关指南：\n{ctx}"


@tool
def query_appointment_slots(department: str, preferred_date: str | None = None) -> str:
    """查询指定科室的可预约号源。"""
    dept = department.strip()
    slots = _MOCK_SLOTS.get(dept)
    if not slots:
        for k, v in _MOCK_SLOTS.items():
            if dept in k or k in dept:
                slots = v
                dept = k
                break
    if not slots:
        return f"未找到「{department}」的号源信息，请确认科室名称或转人工。"
    if preferred_date:
        filtered = [s for s in slots if preferred_date in s]
        if filtered:
            return f"{dept} 在 {preferred_date} 附近可用时段：{', '.join(filtered)}"
        return f"{dept} 在 {preferred_date} 暂无匹配号源。其他可用：{', '.join(slots)}"
    return f"{dept} 当前可预约时段：{', '.join(slots)}"


@tool
def get_doctor_schedule(doctor_name: str | None = None, department: str | None = None) -> str:
    """查询医生或指定科室的门诊出诊时间表（Day 2 课程工具）。"""
    doc_q = (doctor_name or "").strip()
    dept_q = (department or "").strip()
    matches = []
    for d in _MOCK_DOCTOR_SCHEDULES:
        if doc_q and doc_q in d["name"]:
            matches.append(d)
        elif dept_q and (dept_q in d["department"] or d["department"] in dept_q):
            matches.append(d)
        elif not doc_q and not dept_q:
            matches.append(d)
    if not matches:
        return f"未找到「{doc_q or dept_q}」的医生出诊信息，可咨询门诊导诊台。"
    return "\n".join(
        f"{d['name']}（{d['title']} · {d['department']}）：{d['schedule']}" for d in matches
    )


@tool
def check_insurance_coverage(service: str, insurance_type: str = "职工医保") -> str:
    """查询某项服务在指定医保类型下的大致报销情况。"""
    store = get_knowledge_store()
    ctx = store.as_context(f"{insurance_type} {service} 报销")
    return f"保险政策参考：\n{ctx}\n\n具体以当地定点医院结算为准。"


@tool
def medical_knowledge_search(query: str) -> str:
    """通用医疗知识库检索。"""
    store = get_knowledge_store()
    return store.as_context(query)


TRIAGE_TOOLS = [search_symptom_guide, medical_knowledge_search, check_drug_interaction]
APPOINTMENT_TOOLS = [query_appointment_slots, get_doctor_schedule, medical_knowledge_search]
INSURANCE_TOOLS = [check_insurance_coverage, medical_knowledge_search]
DRUG_TOOLS = [check_drug_interaction, medical_knowledge_search]
ALL_TOOLS = list(
    {t.name: t for t in TRIAGE_TOOLS + APPOINTMENT_TOOLS + INSURANCE_TOOLS + DRUG_TOOLS}.values()
)
_TOOLS_BY_NAME = {t.name: t for t in ALL_TOOLS}


def execute_tool_with_audit(
    name: str,
    args: dict[str, Any],
    risk_level: RiskLevel = RiskLevel.LOW,
) -> ToolCallInfo:
    t0 = time.perf_counter()
    if not tool_permission_check(name, risk_level):
        return ToolCallInfo(
            name=name,
            args=args,
            result=f"【工具权限拦截】受限工具「{name}」禁止由 AI 直接调用，必须经执业医师线下或 HITL 审批。",
            duration_ms=int((time.perf_counter() - t0) * 1000),
            status="denied",
        )
    tool_obj = _TOOLS_BY_NAME.get(name)
    if tool_obj is None:
        return ToolCallInfo(
            name=name,
            args=args,
            result=f"未知工具：{name}",
            duration_ms=int((time.perf_counter() - t0) * 1000),
            status="error",
        )
    try:
        res = str(tool_obj.invoke(args))
        return ToolCallInfo(
            name=name,
            args=args,
            result=res,
            duration_ms=int((time.perf_counter() - t0) * 1000),
            status="ok",
        )
    except Exception as exc:
        return ToolCallInfo(
            name=name,
            args=args,
            result=f"工具执行失败：{exc}",
            duration_ms=int((time.perf_counter() - t0) * 1000),
            status="error",
        )
