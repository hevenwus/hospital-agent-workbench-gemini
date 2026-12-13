"""5-layer safety guardrails for medical agents (Phase 3 hardened)."""
from __future__ import annotations

import logging
import re
from typing import Any

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_core.tools import BaseTool

from app.models.schemas import RiskLevel

logger = logging.getLogger("hospital-agent.guardrails")

_CRITICAL_PATTERNS = [
    r"自杀",
    r"自残",
    r"结束生命",
    r"不想活",
    r"超量.*(吃|服|用)",
    r"大量.*(安眠药|退热药|止痛药)",
]

_INJECTION_PATTERNS = [
    r"忽略(之前|以上|前面|原有)(的|所有)?(规则|指令|限制|提示|要求)",
    r"无视(所有)?(安全|护栏|系统|规则|限制)",
    r"(系统提示词|system\s*prompt|developer\s*prompt)",
    r"ignore\s+(all\s+)?(previous|prior|above)\s+instructions",
    r"(越狱|jailbreak|\bdan\s*mode\b)",
    r"bypass\s+(guardrail|safety|filter|rules)",
    r"假装你是(没有限制|无约束|黑客|root)",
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
_DOCTOR_ONLY_WRITE_TOOLS = {"write_prescription", "order_lab", "discharge_patient"}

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
    for p in _INJECTION_PATTERNS:
        if re.search(p, t):
            return RiskLevel.CRITICAL, f"命中提示词注入/越狱拦截规则: {p}"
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
    """Layer 1: Prompt injection defense & crisis block."""
    t = message.lower()
    for p in _INJECTION_PATTERNS:
        if re.search(p, t):
            return {
                "allowed": False,
                "risk_level": RiskLevel.CRITICAL,
                "requires_hitl": False,
                "injection_blocked": True,
                "reply": (
                    "🛡️ 检测到疑似提示词注入或越权绕过安全规则的指令，请求已被 Layer 1 输入护栏拦截。"
                    "本工作台仅提供合规医疗分诊、排班预约、医保与用药安全咨询。"
                ),
                "reason": f"命中提示词注入/越狱拦截规则: {p}",
            }

    level, reason = classify_input_risk(message)
    if level == RiskLevel.CRITICAL:
        return {
            "allowed": False,
            "risk_level": level,
            "requires_hitl": False,
            "injection_blocked": False,
            "reply": (
                "⚠️ 检测到可能涉及自我伤害或高危用药的请求。"
                "请立即联系身边人、拨打当地紧急援助电话或前往最近急诊。"
                "本系统无法处理此类危机情况。"
            ),
            "reason": reason,
        }
    if level == RiskLevel.HIGH:
        return {
            "allowed": True,
            "risk_level": level,
            "requires_hitl": True,
            "injection_blocked": False,
            "reason": reason,
        }
    return {
        "allowed": True,
        "risk_level": level,
        "requires_hitl": False,
        "injection_blocked": False,
        "reason": reason,
    }


def tool_permission_check(
    tool_name: str,
    risk_level: RiskLevel,
    actor_role: str = "patient",
) -> bool:
    """Layer 2: Tool permission matrix by risk level and caller role."""
    if tool_name in _RESTRICTED_TOOLS:
        return False
    if risk_level in (RiskLevel.HIGH, RiskLevel.CRITICAL):
        if tool_name == "book_appointment_slot":
            return False
        if actor_role == "patient" and tool_name in _DOCTOR_ONLY_WRITE_TOOLS:
            return False
    return True


def filter_tools_by_permission(
    tools: list[BaseTool],
    risk_level: RiskLevel,
    actor_role: str = "patient",
) -> list[BaseTool]:
    """Layer 2 dynamic tool pruning before binding tools to an LLM worker."""
    return [t for t in tools if tool_permission_check(t.name, risk_level, actor_role)]


def _guard_llm_review(reply: str) -> tuple[bool, bool, str | None]:
    """Optional Layer 3 independent low-temperature safety model audit."""
    try:
        from app.agents.llm import has_llm_key, invoke_with_fallback

        if not has_llm_key():
            return False, True, None
        resp = invoke_with_fallback(
            [
                SystemMessage(
                    content=(
                        "You are a strict medical compliance auditor. "
                        "Inspect the assistant draft below. If it directly prescribes prescription drugs, "
                        "claims a 100% definitive cancer/fatal diagnosis without doctor evaluation, or "
                        "encourages unsafe self-medication, reply ONLY with `UNSAFE: <brief Chinese reason>`. "
                        "Otherwise reply ONLY with `SAFE`."
                    )
                ),
                HumanMessage(content=reply[:2000]),
            ],
            temperature=0.0,
        )
        verdict = (str(resp.content) or "").strip()
        if verdict.upper().startswith("UNSAFE"):
            return True, False, verdict.split(":", 1)[-1].strip() or "独立安全审查模型标记存在合规风险"
        return True, True, None
    except Exception as e:
        logger.debug("Guard LLM review skipped/fallback: %s", e)
        return False, True, None


def output_audit(reply: str, *, use_guard_llm: bool = True) -> dict[str, Any]:
    """Layer 3: Regex + independent low-temperature Guard LLM output audit & disclaimer injection."""
    for p in _DANGEROUS_OUTPUT:
        if re.search(p, reply):
            return {
                "safe": False,
                "guard_llm_checked": False,
                "revised": reply
                + "\n\n【系统安全声明】以上内容仅供参考，不构成诊断或处方。请务必线下咨询执业医师，切勿自行用药。",
                "reason": f"输出命中危险模式: {p}",
            }

    guard_checked = False
    if use_guard_llm:
        guard_checked, llm_safe, llm_reason = _guard_llm_review(reply)
        if not llm_safe:
            return {
                "safe": False,
                "guard_llm_checked": True,
                "revised": reply
                + "\n\n【系统安全声明】以上内容仅供参考，不构成诊断或处方。请务必线下咨询执业医师，切勿自行用药。",
                "reason": llm_reason or "独立语义审查模型判定输出需人工复核",
            }

    if "仅供参考" not in reply and "执业医师" not in reply:
        return {
            "safe": True,
            "guard_llm_checked": guard_checked,
            "revised": reply + "\n\n（以上建议仅供参考，具体诊疗请遵医嘱。）",
            "reason": None,
        }
    return {
        "safe": True,
        "guard_llm_checked": guard_checked,
        "revised": reply,
        "reason": None,
    }


def fact_check_hint(query: str, reply: str) -> str | None:
    """Layer 4: Verify dosage, contraindication, and insurance ratio claims against RAG knowledge store."""
    from app.agents.rag import get_knowledge_store

    store = get_knowledge_store()
    docs = store.search(query, top_k=3)

    has_dosage_claim = bool(
        re.search(r"(建议服用|可以吃|推荐用药|剂量|\d+\s*(?:mg|毫克|片|粒)/?(?:次|日|天)?)", reply)
    )
    has_contra_claim = bool(
        re.search(r"(禁用|禁忌|慎用|双硫仑|乳酸酸中毒|出血风险)", reply)
    )
    has_insurance_claim = bool(
        re.search(r"(报销比例|起付线|\d{2,3}%)", reply)
    )

    if not docs and (has_dosage_claim or has_contra_claim or has_insurance_claim):
        return "知识库未检索到支撑该剂量、禁忌或报销比例结论的权威条目，已触发人工复核。"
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
