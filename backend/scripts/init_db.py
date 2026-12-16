"""Initialize PostgreSQL 18 + pgvector schema, default seed data, and LangGraph PostgresSaver."""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dotenv import load_dotenv

load_dotenv()

from app.agents.checkpointer import get_checkpointer, get_checkpointer_backend  # noqa: E402
from app.db import close_pool, db_conn, init_schema, run_seed_sql  # noqa: E402


def _print_pg_summary() -> None:
    tables = [
        ("patient_records", "患者档案"),
        ("his_doctor_schedules", "医生排班"),
        ("his_department_slots", "科室号源"),
        ("his_appointments", "挂号记录"),
        ("his_drug_interactions", "药品安全规则"),
        ("his_insurance_policies", "医保政策"),
        ("mdt_invitations", "MDT会诊记录"),
        ("medical_docs", "医疗知识库"),
        ("eval_cases", "自动化评测集"),
        ("hitl_pending", "HITL工单"),
        ("chat_sessions", "会话索引"),
        ("audit_logs", "审计日志"),
        ("staff_credentials", "医师凭证"),
    ]
    counts: list[str] = []
    with db_conn() as conn:
        for tbl, label in tables:
            row = conn.execute(f"SELECT COUNT(*) AS c FROM {tbl}").fetchone()
            counts.append(f"{label}({tbl})={(row or {}).get('c', 0)}")
    print("PostgreSQL table counts:\n  - " + "\n  - ".join(counts))


def main() -> None:
    from app.db import ping

    parser = argparse.ArgumentParser(description="Initialize PostgreSQL 18 + pgvector schema and seed tables")
    parser.add_argument(
        "--with-seed",
        action="store_true",
        default=True,
        help="Run sql/002_seed_medical_docs.sql and sql/006_his_and_seed_data.sql after schema init (default: True)",
    )
    parser.add_argument(
        "--no-seed",
        action="store_false",
        dest="with_seed",
        help="Only initialize schema without running seed SQL scripts",
    )
    args = parser.parse_args()

    pg_status = ping()
    if not pg_status.get("ok"):
        err = pg_status.get("error") or "PostgreSQL connection unavailable"
        print(
            f"PostgreSQL connection failed: {err}\n"
            "Please configure DATABASE_URL (or POSTGRES_URL / PGHOST+PGDATABASE) in .env and ensure PostgreSQL 18 is running.",
            file=sys.stderr,
        )
        close_pool()
        sys.exit(1)

    print(f"Connected to PostgreSQL: {pg_status.get('version', 'ok')} (pgvector={pg_status.get('pgvector')})")
    ok = init_schema()
    print(f"PostgreSQL schema init (sql/001..006): {'ok' if ok else 'failed'}")
    if ok and args.with_seed:
        seeded = run_seed_sql()
        print(f"PostgreSQL SQL seed (002 + 006): {'ok' if seeded else 'failed'}")
        if seeded:
            _print_pg_summary()
    get_checkpointer()
    print(f"Checkpointer backend: {get_checkpointer_backend()}")
    close_pool()
    if not ok:
        sys.exit(1)


if __name__ == "__main__":
    main()
