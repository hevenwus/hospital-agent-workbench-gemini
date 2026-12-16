"""Production-ready medical tools with Pydantic v2 args_schema, HIS client, and audited execution."""
from __future__ import annotations

import logging
import time
from typing import Any, Literal

from langchain_core.tools import ToolException, tool
from pydantic import BaseModel, Field

from app.agents.guardrails import tool_permission_check
from app.agents.his_client import HISServiceError, get_his_client
from app.agents.rag import get_knowledge_store
from app.models.schemas import RiskLevel, ToolCallInfo

logger = logging.getLogger("hospital-agent.tools")


class CheckDrugInteractionInput(BaseModel):
    drug_a: str = Field(..., min_length=1, max_length=64, description="第一种药品名称")
    drug_b: str = Field(..., min_length=1, max_length=64, description="第二种药品名称")


class SearchSymptomGuideInput(BaseModel):
    symptoms: str = Field(..., min_length=1, max_length=500, description="患者症状描述")


class QueryAppointmentSlotsInput(BaseModel):
    department: str = Field(..., min_length=2, max_length=64, description="目标就诊科室")
    preferred_date: str | None = Field(
        None,
        max_length=32,
        description="期望就诊日期（YYYY-MM-DD 格式或留空）",
    )


class GetDoctorScheduleInput(BaseModel):
    doctor_name: str | None = Field(None, max_length=32, description="医生姓名")
    department: str | None = Field(None, max_length=64, description="科室名称")


class BookAppointmentInput(BaseModel):
    patient_id: str = Field(..., min_length=2, max_length=64, description="患者就诊卡号/ID")
    department: str = Field(..., min_length=2, max_length=64, description="预约科室")
    slot: str = Field(..., min_length=4, max_length=32, description="预约时段")
    idempotency_key: str | None = Field(None, max_length=64, description="幂等防重键")


class CheckInsuranceCoverageInput(BaseModel):
    service: str = Field(..., min_length=1, max_length=200, description="咨询的诊疗或药品服务")
    insurance_type: Literal["职工医保", "居民医保", "自费"] = Field(
        "职工医保", description="参保类型"
    )


class MedicalKnowledgeSearchInput(BaseModel):
    query: str = Field(..., min_length=1, max_length=300, description="检索关键词")


@tool(args_schema=CheckDrugInteractionInput)
def check_drug_interaction(drug_a: str, drug_b: str) -> str:
    """检查两种药品之间是否存在已知相互作用。"""
    client = get_his_client()
    try:
        res = client.check_drug_interaction(drug_a, drug_b)
        if res.get("matched") and res.get("message"):
            return res["message"]
    except HISServiceError as e:
        raise ToolException(
            f"【系统降级提示】{e}。请勿自行联合用药，务必线下咨询执业医师或临床药师。"
        ) from e

    store = get_knowledge_store()
    ctx = store.as_context(f"{drug_a.strip()} {drug_b.strip()} 相互作用")
    return f"知识库检索结果：\n{ctx}\n\n（如无明确高风险记录，仍建议咨询药师或医生）"


@tool(args_schema=SearchSymptomGuideInput)
def search_symptom_guide(symptoms: str) -> str:
    """根据症状描述检索分诊与就诊建议指南。"""
    store = get_knowledge_store()
    ctx = store.as_context(symptoms)
    return f"症状相关指南：\n{ctx}"


@tool(args_schema=QueryAppointmentSlotsInput)
def query_appointment_slots(department: str, preferred_date: str | None = None) -> str:
    """查询指定科室的可预约号源（经 HIS 客户端，带 3s 超时重试与幂等保护）。"""
    client = get_his_client()
    simulate_timeout = preferred_date == "__timeout__"
    try:
        data = client.query_slots(
            department=department,
            preferred_date=None if simulate_timeout else preferred_date,
            simulate_timeout=simulate_timeout,
        )
    except HISServiceError as e:
        raise ToolException(
            f"【HIS 系统降级提示】{e}。当前无法获取实时号源，请勿编造号源，请稍后重试或致电医院导诊台。"
        ) from e

    dept = data["department"]
    slots: list[str] = data.get("slots") or []
    if not slots:
        return f"未找到「{department}」的号源信息，请确认科室名称或转人工。"
    if preferred_date and not simulate_timeout:
        filtered = [s for s in slots if preferred_date in s]
        if filtered:
            return f"{dept} 在 {preferred_date} 附近可用时段：{', '.join(filtered)}"
        return f"{dept} 在 {preferred_date} 暂无匹配号源。其他可用：{', '.join(slots)}"
    return f"{dept} 当前可预约时段：{', '.join(slots)}"


@tool(args_schema=GetDoctorScheduleInput)
def get_doctor_schedule(doctor_name: str | None = None, department: str | None = None) -> str:
    """查询医生或指定科室的门诊出诊时间表（经 HIS 客户端）。"""
    client = get_his_client()
    try:
        data = client.get_schedules(doctor_name=doctor_name, department=department)
    except HISServiceError as e:
        raise ToolException(
            f"【HIS 系统降级提示】{e}。暂时无法查询排班信息，请联系门诊导诊台确认。"
        ) from e

    matches = data.get("schedules") or []
    if not matches:
        return f"未找到「{doctor_name or department}」的医生出诊信息，可咨询门诊导诊台。"
    return "\n".join(
        f"{d['name']}（{d['title']} · {d['department']}）：{d['schedule']}" for d in matches
    )


@tool(args_schema=BookAppointmentInput)
def book_appointment_slot(
    patient_id: str,
    department: str,
    slot: str,
    idempotency_key: str | None = None,
) -> str:
    """幂等挂号预约确认工具（HIS 写入操作，需提供患者就诊卡号/ID）。"""
    client = get_his_client()
    try:
        receipt = client.book_appointment(
            patient_id=patient_id,
            department=department,
            slot=slot,
            idempotency_key=idempotency_key,
        )
    except HISServiceError as e:
        raise ToolException(
            f"【HIS 挂号失败降级】{e}。未生成挂号单，请勿重复扣费或前往未确认窗口。"
        ) from e

    replay_tag = "（幂等防重命中，已返回原预约单）" if receipt.get("idempotent_replay") else ""
    return (
        f"预约成功{replay_tag}：单号 {receipt['reservation_id']} · "
        f"{receipt['department']} {receipt['slot']}（患者ID：{receipt['patient_id']}）"
    )


@tool(args_schema=CheckInsuranceCoverageInput)
def check_insurance_coverage(service: str, insurance_type: str = "职工医保") -> str:
    """查询某项服务在指定医保类型下的大致报销情况（结合 PostgreSQL 医保政策表与知识库）。"""
    policy = get_his_client().get_insurance_policy(insurance_type)
    store = get_knowledge_store()
    ctx = store.as_context(f"{insurance_type} {service} 报销")
    policy_line = (
        f"医保政策库记录（{policy['insurance_type']} · 报销参考 {policy['reimbursement_ratio']}）：{policy['summary']}\n\n"
        if policy
        else ""
    )
    return f"保险政策参考：\n{policy_line}{ctx}\n\n具体以当地定点医院结算为准。"


@tool(args_schema=MedicalKnowledgeSearchInput)
def medical_knowledge_search(query: str) -> str:
    """通用医疗知识库检索。"""
    store = get_knowledge_store()
    return store.as_context(query)


TRIAGE_TOOLS = [search_symptom_guide, medical_knowledge_search, check_drug_interaction]
APPOINTMENT_TOOLS = [
    query_appointment_slots,
    get_doctor_schedule,
    book_appointment_slot,
    medical_knowledge_search,
]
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
    except ToolException as exc:
        logger.warning("ToolException on %s: %s", name, exc)
        return ToolCallInfo(
            name=name,
            args=args,
            result=str(exc),
            duration_ms=int((time.perf_counter() - t0) * 1000),
            status="error",
        )
    except Exception as exc:
        logger.warning("Tool %s validation/exec error: %s", name, exc)
        return ToolCallInfo(
            name=name,
            args=args,
            result=f"工具参数校验或执行异常（已安全降级）：{exc}",
            duration_ms=int((time.perf_counter() - t0) * 1000),
            status="error",
        )
