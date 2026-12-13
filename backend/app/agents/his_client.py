"""Production-grade HIS & Clinical Drug DB client using httpx + tenacity (3s timeout, retries, idempotency)."""
from __future__ import annotations

import hashlib
import logging
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

import httpx
from tenacity import (
    before_sleep_log,
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential,
)

from app.config import get_settings

logger = logging.getLogger("hospital-agent.his")


class HISServiceError(RuntimeError):
    """Raised when HIS or Drug DB integration fails after retries."""


_LOCAL_SLOTS: dict[str, list[str]] = {
    "神经内科": ["2026-12-11 09:00", "2026-12-11 14:30", "2026-12-12 10:00"],
    "心内科": ["2026-12-11 08:30", "2026-12-11 15:00", "2026-12-12 09:30"],
    "急诊": ["随时可挂号（24小时开放）"],
    "普通内科": ["2026-12-11 09:30", "2026-12-11 11:00", "2026-12-12 09:00"],
    "消化内科": ["2026-12-11 10:30", "2026-12-12 14:00"],
}

_DUTY_LABELS: dict[str, str] = {
    "on_duty": "当前值班接诊",
    "consulting": "会诊中",
    "scheduled": "按排班出诊",
}

_LOCAL_DOCTOR_SCHEDULES: list[dict[str, Any]] = [
    {
        "doctor_id": "DR-001",
        "name": "张敏",
        "title": "主任医师",
        "department": "神经内科",
        "specialty": "偏头痛、脑血管病、眩晕与神经痛",
        "schedule": "周三上午 08:00-12:00、周五全天 08:00-17:00",
        "duty_status": "on_duty",
        "consultation_room": "门诊3楼 302室",
        "accepts_mdt": True,
    },
    {
        "doctor_id": "DR-005",
        "name": "周磊",
        "title": "副主任医师",
        "department": "神经内科",
        "specialty": "急性头痛鉴别、癫痫与睡眠障碍",
        "schedule": "周一上午 08:00-12:00、周六上午 08:30-11:30",
        "duty_status": "consulting",
        "consultation_room": "神经会诊室 305",
        "accepts_mdt": True,
    },
    {
        "doctor_id": "DR-002",
        "name": "李明",
        "title": "副主任医师",
        "department": "心内科",
        "specialty": "冠心病、胸痛鉴别、心律失常与抗凝管理",
        "schedule": "周一全天 08:00-17:00、周四上午 08:00-12:00",
        "duty_status": "on_duty",
        "consultation_room": "心内诊室 208",
        "accepts_mdt": True,
    },
    {
        "doctor_id": "DR-003",
        "name": "王华",
        "title": "主治医师",
        "department": "普通内科",
        "specialty": "发热待查、呼吸道感染与慢病综合管理",
        "schedule": "周一至周五上午 08:00-12:00",
        "duty_status": "on_duty",
        "consultation_room": "内科诊室 104",
        "accepts_mdt": False,
    },
    {
        "doctor_id": "DR-004",
        "name": "陈静",
        "title": "副主任医师",
        "department": "消化内科",
        "specialty": "急慢性腹痛、胃食管反流与消化道出血",
        "schedule": "周二全天 08:00-17:00、周六上午 08:30-11:30",
        "duty_status": "scheduled",
        "consultation_room": "消化诊室 215",
        "accepts_mdt": True,
    },
    {
        "doctor_id": "DR-006",
        "name": "刘洋",
        "title": "主任医师",
        "department": "急诊",
        "specialty": "胸痛绿色通道、急性危重症抢救与多学科急会诊",
        "schedule": "24小时急诊轮值（当前主班）",
        "duty_status": "on_duty",
        "consultation_room": "急诊抢救区 E1",
        "accepts_mdt": True,
    },
]

_DOCTOR_STATUS_OVERRIDES: dict[str, dict[str, Any]] = {}

_LOCAL_DRUG_INTERACTIONS = {
    frozenset(["阿司匹林", "华法林"]): "高风险：联用显著增加出血风险，禁止常规联用。",
    frozenset(["布洛芬", "阿司匹林"]): "中风险：可能削弱阿司匹林心血管保护作用，建议间隔服用并遵医嘱。",
    frozenset(["二甲双胍", "造影剂"]): "高风险：造影前后需停用二甲双胍，防止乳酸酸中毒。",
    frozenset(["头孢", "酒精"]): "高风险：头孢类抗生素与酒精同服可引发双硫仑样反应，服药及停药7天内严禁饮酒。",
}

# In-memory idempotency store for appointment reservations & query deduplication
_IDEMPOTENCY_CACHE: dict[str, dict[str, Any]] = {}


def make_idempotency_key(action: str, *parts: str) -> str:
    raw = "|".join([action, *[p.strip() for p in parts if p is not None]])
    return "idem-" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _validate_base_url(url: str) -> str:
    parsed = urlparse(url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid external service URL: {url}")
    return url.rstrip("/")


class HISClient:
    """Resilient HTTP client for hospital HIS & Drug DB with tenacity retry + 3s timeout."""

    def __init__(self) -> None:
        settings = get_settings()
        self.timeout_seconds = max(0.5, float(settings.his_timeout_seconds or 3.0))
        self.his_base_url = (
            _validate_base_url(settings.his_api_base_url)
            if settings.his_api_base_url and settings.his_api_base_url.strip()
            else None
        )
        self.his_token = (settings.his_api_token or "").strip() or None
        self.drug_base_url = (
            _validate_base_url(settings.drug_db_api_base_url)
            if settings.drug_db_api_base_url and settings.drug_db_api_base_url.strip()
            else None
        )
        self.drug_key = (settings.drug_db_api_key or "").strip() or None

    @retry(
        stop=stop_after_attempt(3),
        wait=wait_exponential(multiplier=0.15, min=0.1, max=0.8),
        retry=retry_if_exception_type((httpx.TimeoutException, httpx.TransportError)),
        before_sleep=before_sleep_log(logger, logging.WARNING),
        reraise=True,
    )
    def _request_json(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        simulate_timeout: bool = False,
    ) -> dict[str, Any]:
        if simulate_timeout:
            raise httpx.ReadTimeout(f"Simulated HIS timeout (> {self.timeout_seconds}s)")

        with httpx.Client(timeout=self.timeout_seconds) as client:
            resp = client.request(
                method,
                url,
                params=params,
                json=json_body,
                headers=headers,
            )
            resp.raise_for_status()
            return resp.json()

    def query_slots(
        self,
        department: str,
        preferred_date: str | None = None,
        *,
        simulate_timeout: bool = False,
    ) -> dict[str, Any]:
        idem_key = make_idempotency_key("slots", department, preferred_date or "")
        if self.his_base_url or simulate_timeout:
            target = f"{self.his_base_url or 'https://his.invalid'}/api/slots"
            headers = {"Idempotency-Key": idem_key}
            if self.his_token:
                headers["Authorization"] = f"Bearer {self.his_token}"
            try:
                data = self._request_json(
                    "GET",
                    target,
                    params={"department": department, "preferred_date": preferred_date},
                    headers=headers,
                    simulate_timeout=simulate_timeout,
                )
                return {
                    "source": "his_remote",
                    "idempotency_key": idem_key,
                    "department": data.get("department", department),
                    "slots": data.get("slots", []),
                }
            except Exception as e:
                raise HISServiceError(
                    f"HIS 号源服务暂不可用（已重试3次，超时阈值 {self.timeout_seconds}s）：{e}"
                ) from e

        dept = department.strip()
        slots = _LOCAL_SLOTS.get(dept)
        if not slots:
            for k, v in _LOCAL_SLOTS.items():
                if dept in k or k in dept:
                    slots = v
                    dept = k
                    break
        return {
            "source": "his_local_adapter",
            "idempotency_key": idem_key,
            "department": dept,
            "slots": slots or [],
        }

    def get_schedules(
        self,
        doctor_name: str | None = None,
        department: str | None = None,
        *,
        simulate_timeout: bool = False,
    ) -> dict[str, Any]:
        if self.his_base_url or simulate_timeout:
            target = f"{self.his_base_url or 'https://his.invalid'}/api/schedules"
            headers: dict[str, str] = {}
            if self.his_token:
                headers["Authorization"] = f"Bearer {self.his_token}"
            try:
                data = self._request_json(
                    "GET",
                    target,
                    params={"doctor_name": doctor_name, "department": department},
                    headers=headers,
                    simulate_timeout=simulate_timeout,
                )
                return {"source": "his_remote", "schedules": data.get("schedules", [])}
            except Exception as e:
                raise HISServiceError(
                    f"HIS 排班服务暂不可用（已重试3次，超时阈值 {self.timeout_seconds}s）：{e}"
                ) from e

        doc_q = (doctor_name or "").strip()
        dept_q = (department or "").strip()
        matches = []
        for d in _LOCAL_DOCTOR_SCHEDULES:
            if doc_q and doc_q in d["name"]:
                matches.append(d)
            elif dept_q and (dept_q in d["department"] or d["department"] in dept_q):
                matches.append(d)
            elif not doc_q and not dept_q:
                matches.append(d)
        return {"source": "his_local_adapter", "schedules": matches}

    def get_duty_board(
        self,
        *,
        department: str | None = None,
        status: str | None = None,
    ) -> list[dict[str, Any]]:
        dept_q = (department or "").strip()
        status_q = (status or "").strip()
        now_iso = datetime.now(timezone.utc).isoformat()
        rows: list[dict[str, Any]] = []
        for doc in _LOCAL_DOCTOR_SCHEDULES:
            override = _DOCTOR_STATUS_OVERRIDES.get(doc["doctor_id"]) or {}
            duty_status = str(override.get("duty_status") or doc["duty_status"])
            room = str(override.get("consultation_room") or doc["consultation_room"])
            updated_at = str(override.get("updated_at") or now_iso)
            if dept_q and dept_q != "全部" and dept_q not in doc["department"] and doc["department"] not in dept_q:
                continue
            if status_q and status_q != "all" and duty_status != status_q:
                continue
            rows.append(
                {
                    **doc,
                    "duty_status": duty_status,
                    "duty_label": _DUTY_LABELS.get(duty_status, duty_status),
                    "consultation_room": room,
                    "available_slots": list(_LOCAL_SLOTS.get(doc["department"], [])),
                    "updated_at": updated_at,
                }
            )
        priority = {"on_duty": 0, "consulting": 1, "scheduled": 2}
        rows.sort(key=lambda r: (priority.get(r["duty_status"], 9), r["doctor_id"]))
        return rows

    def update_doctor_duty_status(
        self,
        doctor_id: str,
        *,
        duty_status: str,
        consultation_room: str | None = None,
    ) -> dict[str, Any] | None:
        target = next((d for d in _LOCAL_DOCTOR_SCHEDULES if d["doctor_id"] == doctor_id), None)
        if not target:
            return None
        now_iso = datetime.now(timezone.utc).isoformat()
        prev = _DOCTOR_STATUS_OVERRIDES.get(doctor_id) or {}
        _DOCTOR_STATUS_OVERRIDES[doctor_id] = {
            "duty_status": duty_status,
            "consultation_room": (consultation_room or "").strip()
            or prev.get("consultation_room")
            or target["consultation_room"],
            "updated_at": now_iso,
        }
        board = self.get_duty_board()
        return next((r for r in board if r["doctor_id"] == doctor_id), None)

    def pick_recommended_doctor(self, department: str) -> dict[str, Any] | None:
        matches = self.get_duty_board(department=department)
        if not matches:
            return None
        return matches[0]

    def book_appointment(
        self,
        *,
        patient_id: str,
        department: str,
        slot: str,
        idempotency_key: str | None = None,
        simulate_timeout: bool = False,
    ) -> dict[str, Any]:
        idem_key = idempotency_key or make_idempotency_key("book", patient_id, department, slot)
        if idem_key in _IDEMPOTENCY_CACHE:
            cached = dict(_IDEMPOTENCY_CACHE[idem_key])
            cached["idempotent_replay"] = True
            return cached

        if self.his_base_url or simulate_timeout:
            target = f"{self.his_base_url or 'https://his.invalid'}/api/appointments"
            headers = {"Idempotency-Key": idem_key}
            if self.his_token:
                headers["Authorization"] = f"Bearer {self.his_token}"
            try:
                data = self._request_json(
                    "POST",
                    target,
                    json_body={
                        "patient_id": patient_id,
                        "department": department,
                        "slot": slot,
                    },
                    headers=headers,
                    simulate_timeout=simulate_timeout,
                )
                _IDEMPOTENCY_CACHE[idem_key] = data
                return {**data, "idempotency_key": idem_key, "idempotent_replay": False}
            except Exception as e:
                raise HISServiceError(
                    f"HIS 挂号确认服务暂不可用（已重试3次）：{e}"
                ) from e

        receipt = {
            "reservation_id": "HIS-" + hashlib.md5(idem_key.encode()).hexdigest()[:8].upper(),
            "patient_id": patient_id,
            "department": department,
            "slot": slot,
            "status": "reserved",
            "idempotency_key": idem_key,
            "idempotent_replay": False,
            "reserved_at": datetime.now(timezone.utc).isoformat(),
            "source": "his_local_adapter",
        }
        _IDEMPOTENCY_CACHE[idem_key] = receipt
        return receipt

    def check_drug_interaction(
        self,
        drug_a: str,
        drug_b: str,
        *,
        simulate_timeout: bool = False,
    ) -> dict[str, Any]:
        if self.drug_base_url or simulate_timeout:
            target = f"{self.drug_base_url or 'https://drugdb.invalid'}/api/interactions"
            headers: dict[str, str] = {}
            if self.drug_key:
                headers["Authorization"] = f"Bearer {self.drug_key}"
            try:
                data = self._request_json(
                    "GET",
                    target,
                    params={"drug_a": drug_a, "drug_b": drug_b},
                    headers=headers,
                    simulate_timeout=simulate_timeout,
                )
                return {
                    "source": "pharmacopeia_remote",
                    "matched": bool(data.get("matched", True)),
                    "message": str(data.get("message", "")),
                }
            except Exception as e:
                raise HISServiceError(
                    f"权威药品相互作用库暂不可用（已重试3次，严禁脑补用药建议）：{e}"
                ) from e

        a, b = drug_a.strip(), drug_b.strip()
        for pair, msg in _LOCAL_DRUG_INTERACTIONS.items():
            d1, d2 = tuple(pair)
            if (d1 in a and d2 in b) or (d2 in a and d1 in b):
                return {"source": "pharmacopeia_local", "matched": True, "message": msg}
        return {"source": "pharmacopeia_local", "matched": False, "message": ""}


def get_his_client() -> HISClient:
    return HISClient()
