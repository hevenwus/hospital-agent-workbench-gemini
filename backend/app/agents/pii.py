"""Phase 3 PII Redaction Middleware — masks patient identifiers before external LLM & audit storage."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

_CLINICAL_NAME_STOPLIST = {
    "头痛", "头疼", "发烧", "发热", "低烧", "高烧", "胸痛", "胸闷", "腹痛", "咳嗽",
    "医生", "医师", "护士", "挂号", "预约", "排班", "医保", "保险", "报销", "处方",
    "开药", "药物", "急诊", "门诊", "内科", "外科", "神经", "心脏", "消化", "没有",
    "需要", "想要", "请问", "你好", "您好", "谢谢", "可以", "应该", "不能", "怎么",
    "阿司", "匹林", "华法", "布洛", "二甲", "双胍", "头孢", "酒精", "今天", "明天",
}

_RE_ID_CARD = re.compile(
    r"(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)"
)
_RE_PHONE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
_RE_EMAIL = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_RE_BANK_CARD = re.compile(r"(?<!\d)(?:62\d{14,17}|4\d{15}|5[1-5]\d{14})(?!\d)")
_RE_MRN = re.compile(
    r"(住院号|病历号|就诊卡号|医保卡号|诊疗卡号|社保卡号|患者ID|卡号)\s*([:：#]?)\s*([A-Za-z0-9-]{4,24})",
    re.IGNORECASE,
)
_RE_NAME = re.compile(
    r"(患者姓名|姓名|患者|我叫|本人)\s*([:：]?)\s*([\u4e00-\u9fa5]{2,4})(?=[，,。.\s；;、\n]|$)"
)


@dataclass
class RedactResult:
    redacted_text: str
    count: int = 0
    categories: list[str] = field(default_factory=list)
    tokens: dict[str, str] = field(default_factory=dict)


def redact_pii(text: str) -> RedactResult:
    """Mask Chinese PII patterns (ID card, mobile phone, MRN/insurance ID, email, bank card, explicit name)."""
    if not text:
        return RedactResult(redacted_text="")

    out = text
    count = 0
    categories: list[str] = []
    tokens: dict[str, str] = {}
    counters: dict[str, int] = {}

    def _next_token(kind: str, raw: str) -> str:
        nonlocal count
        counters[kind] = counters.get(kind, 0) + 1
        tok = f"[{kind}_{counters[kind]}]"
        tokens[tok] = raw
        count += 1
        if kind not in categories:
            categories.append(kind)
        return tok

    out = _RE_ID_CARD.sub(lambda m: _next_token("ID_CARD", m.group(0)), out)
    out = _RE_BANK_CARD.sub(lambda m: _next_token("BANK_CARD", m.group(0)), out)
    out = _RE_PHONE.sub(lambda m: _next_token("PHONE", m.group(0)), out)
    out = _RE_EMAIL.sub(lambda m: _next_token("EMAIL", m.group(0)), out)

    def _sub_mrn(m: re.Match[str]) -> str:
        label, sep, val = m.group(1), m.group(2), m.group(3)
        if val.startswith("[") and val.endswith("]"):
            return m.group(0)
        tok = _next_token("MRN", val)
        return f"{label}{sep or '：'}{tok}"

    out = _RE_MRN.sub(_sub_mrn, out)

    def _sub_name(m: re.Match[str]) -> str:
        prefix, sep, cand = m.group(1), m.group(2), m.group(3)
        if cand in _CLINICAL_NAME_STOPLIST:
            return m.group(0)
        # Only match "患者xxx" without separator if explicitly 2-3 chars and not common clinical phrase
        if prefix == "患者" and not sep and len(cand) > 3:
            return m.group(0)
        tok = _next_token("NAME", cand)
        return f"{prefix}{sep or ''}{tok}"

    out = _RE_NAME.sub(_sub_name, out)

    return RedactResult(
        redacted_text=out,
        count=count,
        categories=categories,
        tokens=tokens,
    )


def redact_value(value: Any) -> Any:
    """Recursively mask PII in strings/lists/dicts prior to audit logging or external LLM export."""
    if isinstance(value, str):
        return redact_pii(value).redacted_text
    if isinstance(value, list):
        return [redact_value(v) for v in value]
    if isinstance(value, dict):
        return {k: redact_value(v) for k, v in value.items()}
    return value
