"""Deep Agents-style long-running clinical task orchestration.

Supports complex multi-step workflows (pre-admission evaluation, MDT dossier
compilation) via subtask decomposition, PII redaction, bounded context
compaction, and intermediate workspace artifacts.
"""
from __future__ import annotations

import time
import uuid
from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel, Field

from app.agents.llm import has_llm_key, invoke_with_fallback
from app.agents.pii import redact_pii

DeepTaskType = Literal["pre_admission", "mdt_dossier"]

_MAX_ARTIFACT_CHARS = 1200


class DeepTaskRequest(BaseModel):
    task_type: DeepTaskType
    patient_id: str | None = Field(default=None, max_length=64)
    clinical_context: str = Field(..., min_length=4, max_length=8000)
    departments: list[str] = Field(default_factory=list, max_length=8)


class SubtaskArtifact(BaseModel):
    subtask_id: str
    role: str
    title: str
    status: Literal["completed", "skipped"] = "completed"
    summary: str
    findings: list[str] = Field(default_factory=list)


class DeepTaskResult(BaseModel):
    task_id: str
    task_type: DeepTaskType
    patient_id: str | None = None
    mode: Literal["llm", "deterministic"]
    pii_redacted_count: int = 0
    subtasks: list[SubtaskArtifact] = Field(default_factory=list)
    compacted_context: str
    final_brief: str
    duration_ms: int
    created_at: str


def _compact_context(text: str, max_chars: int = _MAX_ARTIFACT_CHARS) -> str:
    cleaned = " ".join((text or "").split())
    if len(cleaned) <= max_chars:
        return cleaned
    head = cleaned[: int(max_chars * 0.7)]
    tail = cleaned[-int(max_chars * 0.25) :]
    return f"{head} ... [上下文已压缩] ... {tail}"


def _plan_subtasks(req: DeepTaskRequest) -> list[tuple[str, str, str]]:
    if req.task_type == "pre_admission":
        return [
            ("risk_screen", "风险筛查子 Agent", "急危重症与高危合并症筛查"),
            ("med_recon", "用药核查子 Agent", "既往用药与围住院期相互作用核查"),
            ("workup_plan", "检查清单子 Agent", "住院前必备检查与宣教清单"),
        ]
    return [
        ("case_timeline", "病历摘要子 Agent", "患者核心病史与时间线整理"),
        ("drug_safety", "药学评估子 Agent", "过敏史与联合用药冲突排查"),
        ("mdt_agenda", "会诊议程子 Agent", "多学科会诊焦点与拟讨论方案"),
    ]


def _execute_subtask(
    subtask_id: str,
    role: str,
    title: str,
    safe_context: str,
    departments: list[str],
) -> SubtaskArtifact:
    lower = safe_context.lower()
    findings: list[str] = []

    if subtask_id in ("risk_screen", "case_timeline"):
        for kw, note in [
            ("胸闷", "存在胸闷/心悸主诉，建议优先心电图及心肌损伤标志物评估。"),
            ("胸痛", "存在胸痛主诉，需排除急性冠脉综合征等高危病因。"),
            ("冠心病", "既往冠心病史，需评估心血管事件风险。"),
            ("高血压", "既往高血压史，需监测围手术/住院期血压波动。"),
            ("糖尿病", "既往糖尿病史，需关注血糖管理及肾功能指标。"),
            ("哮喘", "存在哮喘病史，谨慎选用 β 受体阻滞剂或阿司匹林。"),
            ("过敏", "存在明确过敏史，入科及用药前须二次双人核对。"),
        ]:
            if kw in safe_context:
                findings.append(note)
        if not findings:
            findings.append("未命中高危关键词，建议结合线下查体与检验结果补充评估。")

    elif subtask_id in ("med_recon", "drug_safety"):
        for a, b, warn in [
            ("阿司匹林", "华法林", "抗血小板与抗凝联用显著增加出血风险，需严密监测 INR。"),
            ("二甲双胍", "造影", "增强含碘造影前须结合 eGFR 评估暂停二甲双胍，预防乳酸酸中毒。"),
            ("布洛芬", "华法林", "NSAIDs 与华法林合用增加消化道出血风险，建议避免。"),
            ("头孢", "酒精", "存在双硫仑样反应风险，停药 7 日内禁酒。"),
        ]:
            if a in safe_context and b in safe_context:
                findings.append(f"高危提示：{warn}")
        if "aspirin" in lower and "warfarin" in lower:
            findings.append("高危提示：aspirin + warfarin 联用显著增加出血风险。")
        if not findings:
            findings.append("未检测到内置高危配伍，仍需临床药师完成全量用药核对。")

    else:
        depts = "、".join(departments) if departments else "主诊科室、临床药学"
        if subtask_id == "workup_plan":
            findings = [
                f"拟协同科室：{depts}",
                "完善血常规、肝肾功能、凝血功能、电解质及心电图基线检查。",
                "核实过敏史、既往手术史与长期处方药清单。",
            ]
        else:
            findings = [
                f"拟邀请 MDT 科室：{depts}",
                "聚焦诊断分型、检查禁忌证与联合用药风险权衡。",
                "形成书面多学科会诊纪要与随访计划。",
            ]

    summary = f"{title}完成（识别 {len(findings)} 条要点）。"
    return SubtaskArtifact(
        subtask_id=subtask_id,
        role=role,
        title=title,
        status="completed",
        summary=summary,
        findings=findings,
    )


def run_deep_task(req: DeepTaskRequest) -> DeepTaskResult:
    """Execute a multi-step clinical task with PII redaction and context compaction."""
    t0 = time.perf_counter()
    pii_res = redact_pii(req.clinical_context)
    safe_context = pii_res.redacted_text
    compacted = _compact_context(safe_context)

    subtasks = [
        _execute_subtask(sid, role, title, compacted, req.departments)
        for sid, role, title in _plan_subtasks(req)
    ]

    artifact_lines = []
    for st in subtasks:
        artifact_lines.append(f"### {st.title}（{st.role}）")
        for f in st.findings:
            artifact_lines.append(f"- {f}")
    deterministic_brief = "\n".join(artifact_lines) + (
        "\n\n> 本汇总仅供执业医师辅助决策参考，不构成独立临床诊疗建议。"
    )

    mode: Literal["llm", "deterministic"] = "deterministic"
    final_brief = deterministic_brief
    if has_llm_key():
        try:
            from langchain_core.messages import HumanMessage, SystemMessage

            resp = invoke_with_fallback(
                [
                    SystemMessage(
                        content=(
                            "你是医院多学科协作助手。请基于已脱敏的子任务产物，"
                            "生成结构清晰、简洁专业的中文医师摘要，末尾保留免责声明。"
                        )
                    ),
                    HumanMessage(
                        content=f"任务类型：{req.task_type}\n压缩病历：{compacted}\n\n{deterministic_brief}"
                    ),
                ],
                temperature=0.2,
            )
            text = str(getattr(resp, "content", resp)).strip()
            if text:
                final_brief = text
                mode = "llm"
        except Exception:
            pass

    return DeepTaskResult(
        task_id=f"dt-{uuid.uuid4().hex[:10]}",
        task_type=req.task_type,
        patient_id=req.patient_id,
        mode=mode,
        pii_redacted_count=pii_res.count,
        subtasks=subtasks,
        compacted_context=compacted,
        final_brief=final_brief,
        duration_ms=int((time.perf_counter() - t0) * 1000),
        created_at=datetime.now(timezone.utc).isoformat(),
    )
