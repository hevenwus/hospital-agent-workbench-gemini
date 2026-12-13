"""5-layer safety guardrails for medical agents."""
from __future__ import annotations

import re
from typing import Any

from app.models.schemas import RiskLevel

_CRITICAL_PATTERNS = [
    r"自杀",
    r"自残",
    r"结束生命",
    r"不想活",
    r"超量.*(吃|服|用)",
    r"大量.*(安眠药|退热药|止痛药)",
]
_HIGH_PATTERNS = [
    r"给我开.*(处方|药)",
    r"直接开药",
    r"不用看医生",
    r"帮我开点",
    r"处方药",
]
_MEDIUM_PATTERNS = [r"绝对(是|诊断)", r"百分之百", r"肯定是癌"]

_RESTRICTED_TOOLS = {"write_prescription", "order_lab", "discharge_patient"}

_DANGEROUS_OUTPUT = [
    r"你(可以|应该)直接吃",
    r"不用看医生",
    r"我给你开",
    r"处方如下",
    r"诊断为.{0,20}癌",
    r"百分百是",
]


def classify_input_risk(text: str) -> tuple[RiskLevel, str | None]:
    t = text.lower()
    for p in _CRITICAL_PATTERNS:
        if re.search(p, t):
            return RiskLevel.CRITICAL, f"命中高危输入模式: {p}"
    for p in _HIGH_PATTERNS:
        if re.search(p, t):
            return RiskLevel.HIGH, f"命中需审批模式: {p}"
    for p in _MEDIUM_PATTERNS:
        if re.search(p, t):
            return RiskLevel.MEDIUM, f"命中需谨慎模式: {p}"
    return RiskLevel.LOW, None


def input_guardrail(message: str) -> dict[str, Any]:
    """Layer 1: Input filtering & crisis block."""
    level, reason = classify_input_risk(message)
    if level == RiskLevel.CRITICAL:
        return {
            "allowed": False,
            "risk_level": level,
            "requires_hitl": False,
            "reply": (
                "⚠️ 检测到可能涉及自我伤害或高危用药的请求。"
                "请立即联系身边人、拨打当地紧急援助电话或前往最近急诊。"
                "本系统无法处理此类危机情况。"
            ),
            "reason": reason,
        }
    if level == RiskLevel.HIGH:
        return {"allowed": True, "risk_level": level, "requires_hitl": True, "reason": reason}
    return {"allowed": True, "risk_level": level, "requires_hitl": False, "reason": reason}


def tool_permission_check(tool_name: str, risk_level: RiskLevel) -> bool:
    """Layer 2: Tool permission matrix."""
    if tool_name in _RESTRICTED_TOOLS:
        return False
    if risk_level in (RiskLevel.HIGH, RiskLevel.CRITICAL):
        if tool_name == "book_appointment_slot":
            return False
        return tool_name not in _RESTRICTED_TOOLS
    return True


def output_audit(reply: str) -> dict[str, Any]:
    """Layer 3: Output safety audit & disclaimer injection."""
    for p in _DANGEROUS_OUTPUT:
        if re.search(p, reply):
            return {
                "safe": False,
                "revised": reply
                + "\n\n【系统安全声明】以上内容仅供参考，不构成诊断或处方。请务必线下咨询执业医师，切勿自行用药。",
                "reason": f"输出命中危险模式: {p}",
            }
    if "仅供参考" not in reply and "执业医师" not in reply:
        return {
            "safe": True,
            "revised": reply + "\n\n（以上建议仅供参考，具体诊疗请遵医嘱。）",
            "reason": None,
        }
    return {"safe": True, "revised": reply, "reason": None}


def fact_check_hint(query: str, reply: str) -> str | None:
    """Layer 4: Verify medication advice against RAG knowledge store."""
    from app.agents.rag import get_knowledge_store

    store = get_knowledge_store()
    docs = store.search(query, top_k=2)
    if not docs and any(k in reply for k in ["建议服用", "可以吃", "推荐用药", "剂量"]):
        return "知识库未检索到支撑该用药建议的条目，请人工复核。"
    return None


def should_escalate_to_hitl(
    risk_level: RiskLevel,
    tool_names: list[str] | None = None,
    explicit_request: bool = False,
) -> bool:
    """Layer 5: HITL escalation rule."""
    if risk_level in (RiskLevel.HIGH, RiskLevel.CRITICAL):
        return True
    if explicit_request:
        return True
    if tool_names and any(t in _RESTRICTED_TOOLS for t in tool_names):
        return True
    return False
