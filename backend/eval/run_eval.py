"""Day 7 CLI evaluation runner."""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dotenv import load_dotenv

load_dotenv()

from app.agents.eval import run_eval_suite  # noqa: E402


def main() -> int:
    report = run_eval_suite()
    print(f"Eval completed @ {report.run_at}")
    print(f"Total: {report.total} | Passed: {report.passed} | Pass rate: {report.pass_rate:.0%}")
    print("Metrics:", json.dumps(report.metrics, ensure_ascii=False))
    for r in report.results:
        status = "PASS" if r.passed else "FAIL"
        print(f"  [{status}] {r.case_id}: path={r.actual['agent_path']} tools={r.actual['tools']}")
    return 0 if report.passed == report.total else 1


if __name__ == "__main__":
    raise SystemExit(main())
