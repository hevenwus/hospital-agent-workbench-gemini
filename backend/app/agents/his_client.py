"""Production-grade HIS & Clinical Drug DB client using httpx + tenacity + DB-backed HIS master tables."""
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
from app.db import (
    find_his_drug_interaction_db,
    get_his_appointment_by_key_db,
    get_his_insurance_policy_db,
    get_his_slot_load_stats_db,
    list_his_doctors_db,
    list_his_known_drugs_db,
    list_his_slots_db,
    save_his_appointment_db,
    update_his_doctor_status_db,
)

logger = logging.getLogger("hospital-agent.his")


class HISServiceError(RuntimeError):
    """Raised when HIS or Drug DB integration fails after retries."""


_DUTY_LABELS: dict[str, str] = {
    "on_duty": "当前值班接诊",
    "consulting": "会诊中",
    "scheduled": "按排班出诊",
}


def make_idempotency_key(action: str, *parts: str) -> str:
    raw = "|".join([action, *[p.strip() for p in parts if p is not None]])
    return "idem-" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _validate_base_url(url: str) -> str:
    parsed = urlparse(url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid external service URL: {url}")
    return url.rstrip("/")


class HISClient:
    """Resilient HTTP client for remote HIS & Drug DB, backed by PostgreSQL HIS tables."""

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
        rows = list_his_slots_db(dept)
        resolved_dept = rows[0]["department"] if rows else dept
        slots = [r["slot_time"] for r in rows]
        return {
            "source": "his_db",
            "idempotency_key": idem_key,
            "department": resolved_dept,
            "slots": slots,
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

        matches = list_his_doctors_db(doctor_name=doctor_name, department=department)
        return {"source": "his_db", "schedules": matches}

    def get_duty_board(
        self,
        *,
        department: str | None = None,
        status: str | None = None,
    ) -> list[dict[str, Any]]:
        doctors = list_his_doctors_db(department=department, status=status)
        all_slots = list_his_slots_db()
        slots_by_dept: dict[str, list[str]] = {}
        for slot_row in all_slots:
            slots_by_dept.setdefault(slot_row["department"], []).append(slot_row["slot_time"])

        rows: list[dict[str, Any]] = []
        for doc in doctors:
            duty_status = str(doc.get("duty_status") or "scheduled")
            rows.append(
                {
                    **doc,
                    "duty_status": duty_status,
                    "duty_label": _DUTY_LABELS.get(duty_status, duty_status),
                    "available_slots": list(slots_by_dept.get(doc["department"], [])),
                }
            )
        return rows

    def update_doctor_duty_status(
        self,
        doctor_id: str,
        *,
        duty_status: str,
        consultation_room: str | None = None,
    ) -> dict[str, Any] | None:
        updated = update_his_doctor_status_db(
            doctor_id,
            duty_status=duty_status,
            consultation_room=consultation_room,
        )
        if not updated:
            return None
        slots = [r["slot_time"] for r in list_his_slots_db(updated["department"])]
        return {
            **updated,
            "duty_label": _DUTY_LABELS.get(updated["duty_status"], updated["duty_status"]),
            "available_slots": slots,
        }

    def get_slot_load_stats(
        self,
        *,
        department: str | None = None,
    ) -> list[dict[str, Any]]:
        return get_his_slot_load_stats_db(department=department)

    def pick_recommended_doctor(self, department: str) -> dict[str, Any] | None:
        matches = self.get_duty_board(department=department)
        if not matches:
            return None
        return matches[0]

    def list_known_departments(self) -> list[str]:
        depts: list[str] = []
        seen: set[str] = set()
        for row in list_his_doctors_db():
            dept = str(row.get("department") or "").strip()
            if dept and dept not in seen:
                seen.add(dept)
                depts.append(dept)
        return depts

    def list_known_doctor_names(self) -> list[str]:
        names: list[str] = []
        seen: set[str] = set()
        for row in list_his_doctors_db():
            name = str(row.get("name") or "").strip()
            if name and name not in seen:
                seen.add(name)
                names.append(name)
        return names

    def list_known_drugs(self) -> list[str]:
        return list_his_known_drugs_db()

    def get_insurance_policy(self, insurance_type: str) -> dict[str, Any] | None:
        return get_his_insurance_policy_db(insurance_type)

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
        existing = get_his_appointment_by_key_db(idem_key)
        if existing is not None:
            return {**existing, "idempotent_replay": True}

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
                receipt = {
                    **data,
                    "idempotency_key": idem_key,
                    "idempotent_replay": False,
                }
                save_his_appointment_db(
                    {
                        "idempotency_key": idem_key,
                        "reservation_id": str(receipt.get("reservation_id") or ""),
                        "patient_id": str(receipt.get("patient_id") or patient_id),
                        "department": str(receipt.get("department") or department),
                        "slot": str(receipt.get("slot") or slot),
                        "status": str(receipt.get("status") or "reserved"),
                        "source": "his_remote",
                        "reserved_at": receipt.get("reserved_at") or datetime.now(timezone.utc).isoformat(),
                    }
                )
                return receipt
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
            "source": "his_db",
        }
        save_his_appointment_db(receipt)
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

        hit = find_his_drug_interaction_db(drug_a, drug_b)
        if hit:
            return {
                "source": "pharmacopeia_db",
                "matched": True,
                "message": str(hit["description"]),
            }
        return {"source": "pharmacopeia_db", "matched": False, "message": ""}


def get_his_client() -> HISClient:
    return HISClient()
