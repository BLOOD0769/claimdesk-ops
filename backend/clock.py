"""One place that knows about time.

Three clocks live in this app, on purpose:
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
from datetime import date, datetime
from pathlib import Path

_DATA = Path(__file__).resolve().parent.parent / "data"
with open(_DATA / "policies.json", encoding="utf-8") as _f:
    DATASET_TODAY = date.fromisoformat(json.load(_f)["today"])


def today():
    """The dataset's day -- validation anchor."""
    return DATASET_TODAY


def today_str():
    return DATASET_TODAY.isoformat()


def now_str():
    """Real IST wall clock, no timezone suffix -- audit stamps only."""
    return datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
