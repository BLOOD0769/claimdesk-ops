"""One place that knows about time.

The app uses separate timestamps for demo filing, auditing, and SLA evaluation.
- DATASET_TODAY: the day the synthetic world lives on (policies.json
  "today", 2026-12-12). All validation anchors here -- judge fixtures
  behave identically on any machine, and the app stays consistent with
  the dataset even if the laptop clock drifts.
- now_str(): the real IST wall clock, used ONLY for audit stamps on
  live actions (filing receipts, ops status changes). It records when
  something actually happened on this machine.
- the run-sla `now` argument: the SLA job never reads the wall clock;
  it computes entirely against the `now` it is given, so it is
  deterministic and testable (B5).
"""
import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

_DATA = Path(__file__).resolve().parent.parent / "data"
with open(_DATA / "policies.json", encoding="utf-8") as _f:
    DATASET_TODAY = date.fromisoformat(json.load(_f)["today"])

IST = timezone(timedelta(hours=5, minutes=30), "IST")


def today():
    """The dataset's day -- validation anchor."""
    return DATASET_TODAY


def today_str():
    return DATASET_TODAY.isoformat()


def now_str():
    """Real IST wall clock, no timezone suffix -- audit stamps only."""
    return datetime.now(IST).strftime("%Y-%m-%dT%H:%M:%S")


def report_now_str():
    """Server-stamped filing time on the dataset's date."""
    return f"{today_str()}T{datetime.now(IST):%H:%M:%S}"
