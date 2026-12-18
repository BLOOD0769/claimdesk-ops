"""Why does this claim need someone's attention, and whose move is it?

Pure functions, no I/O: the server gathers a claim row plus a few audit
signals and this module turns them into the scannable summary the ops
queue and the case pane show. It never changes a claim -- it explains
the state the engine, the SLA job and humans have already produced.

Nothing here is customer-facing: reasons quote internal rule text.
"""
import re
from datetime import datetime

import rules
from engine.sla import BREACH_AFTER_HOURS, REMINDER_AFTER_HOURS, REMINDER_LIMIT

# Whose move it is, by status. "ops" means the claims team must act.
OWNER = {
    "SUBMITTED": "ops",
    "DOCS_PENDING": "customer",
    "MANUAL_REVIEW": "ops",
    "SENIOR_REVIEW": "ops",
    "GARAGE_ESTIMATE_PENDING": "garage",
    "CUSTOMER_CONFIRMATION_PENDING": "customer",
    "FAST_TRACK_APPROVED": "settlement",
    "APPROVED": "settlement",
    "REJECT_RECOMMENDED": "ops",
    "REJECTED": "closed",
    "SETTLED": "closed",
    "AUTO_CLOSED": "closed",
    "WITHDRAWN": "closed",
}

# The SLA job's S3 clock (48h) runs on these statuses.
REVIEW_SLA_STATUSES = ("MANUAL_REVIEW", "SENIOR_REVIEW", "CUSTOMER_CONFIRMATION_PENDING")

FLAG_WORDS = {
    "EARLY_CLAIM": "Early claim — incident soon after cover started",
    "LATE_INTIMATION": "Late intimation — reported long after the incident",
    "DUPLICATE_SUSPECTED": "Possible duplicate — another claim within 3 days",
    "TOTAL_LOSS_CANDIDATE": "Total-loss candidate — repair near the car's value",
    "HIGH_VALUE": "High value — payout above the senior-review threshold",
    "ZERO_DEP_EXHAUSTED": "Zero-dep add-on used up for this policy year",
    "NCB_ADVISORY": "Payout smaller than the no-claim bonus at stake",
    "POLICY_INACTIVE": "Policy not active on the incident date",
    "EXCLUSION": "Declared exclusion (licence, alcohol, commercial use or cause)",
}

_RULE_RE = re.compile(r"^(R[1-8])\s*:\s*(.*)$", re.S)


def parse_rule(detail):
    """'R7: payout ... -> fast track' -> ('R7', 'payout ... -> fast track')."""
    m = _RULE_RE.match((detail or "").strip())
    return (m.group(1), m.group(2).strip()) if m else (None, (detail or "").strip())


def _hours_between(start, end):
    try:
        a = datetime.strptime(start, "%Y-%m-%dT%H:%M:%S")
        b = datetime.strptime(end, "%Y-%m-%dT%H:%M:%S")
    except (TypeError, ValueError):
        return 0
    return max(0, int((b - a).total_seconds() // 3600))


def triage_summary(triaged_event):
    """The engine's latest decision on this claim, split into rule + words."""
    if not triaged_event:
        return None
    rule, reason = parse_rule(triaged_event.get("detail"))
    return {"rule": rule, "reason": reason, "at": triaged_event.get("at")}


def assess(claim, signals, now):
    """Summarise a claim for the ops queue.

    claim   -- dict with status, status_updated_at, flags, estimate (list),
               missing_documents, reminders_sent, garage_request (dict|None),
               payout_breakdown (dict|None), approved_amount_inr
    signals -- dict of audit signals by action: TRIAGED (latest event),
               REVIEW_FLAG (list of every risk-flag detail on the claim),
               GARAGE_ESTIMATE_RECEIVED (latest event)
    now     -- 'YYYY-MM-DDTHH:MM:SS' (server clock)

    Returns {owner, level, headline, reasons[], waiting_hours, sla, next_step}.
    level: "urgent" > "attention" > "waiting" > "clear" > "closed".
    """
    status = claim["status"]
    owner = OWNER.get(status, "ops")
    waiting = _hours_between(claim.get("status_updated_at"), now)
    reasons = []          # (code, text) in priority order
    level = "clear"

    def add(code, text, lvl):
        nonlocal level
        reasons.append({"code": code, "text": text})
        order = ["closed", "clear", "waiting", "attention", "urgent"]
        if order.index(lvl) > order.index(level):
            level = lvl

    sla = None
    if status in REVIEW_SLA_STATUSES:
        sla = {"limit_hours": BREACH_AFTER_HOURS,
               "remaining_hours": BREACH_AFTER_HOURS - waiting,
               "breached": waiting > BREACH_AFTER_HOURS}
    elif status == "DOCS_PENDING":
        sla = {"limit_hours": REMINDER_AFTER_HOURS,
               "remaining_hours": REMINDER_AFTER_HOURS - waiting,
               "breached": False}

    breakdown = claim.get("payout_breakdown") or {}
    garage_priced = breakdown.get("source") == "garage_estimate"
    has_prices = bool(claim.get("estimate")) or garage_priced or breakdown.get("type") == "theft"
    gr = claim.get("garage_request") or {}

    if owner == "closed":
        level = "closed"
        reasons.append({"code": "CLOSED", "text": f"Closed — {status.replace('_', ' ').lower()}"})
    else:
        if sla and sla["breached"] and owner in ("ops", "customer"):
            who = "in review" if owner == "ops" else "waiting on the customer"
            add("SLA_BREACH", f"SLA breached — {waiting}h {who} (limit {BREACH_AFTER_HOURS}h)",
                "urgent")
        if status == "REJECT_RECOMMENDED":
            add("REJECT_RECOMMENDED",
                "Engine recommends rejection — a human must confirm or override", "urgent")
        if status == "GARAGE_ESTIMATE_PENDING":
            add("WITH_GARAGE",
                f"With {gr.get('garage_name') or 'the workshop'} for a verified estimate",
                "waiting")
        elif status in ("MANUAL_REVIEW", "SENIOR_REVIEW", "SUBMITTED") and garage_priced \
                and signals.get("GARAGE_ESTIMATE_RECEIVED"):
            add("GARAGE_ESTIMATE_IN", "Workshop estimate received — ready for a decision",
                "attention")
        elif status in ("MANUAL_REVIEW", "SENIOR_REVIEW", "SUBMITTED") and not has_prices:
            add("UNPRICED", "No repair prices yet — send it to a workshop", "attention")
        for detail in signals.get("REVIEW_FLAG") or []:
            add("REVIEW_FLAG", detail, "attention")
        for flag in claim.get("flags") or []:
            if flag in ("NCB_ADVISORY",) and status != "CUSTOMER_CONFIRMATION_PENDING":
                continue
            if flag in ("POLICY_INACTIVE", "EXCLUSION") and status != "REJECT_RECOMMENDED":
                continue
            add(flag, FLAG_WORDS.get(flag, flag.replace("_", " ").title()),
                "attention" if owner == "ops" else "waiting")
        if status == "DOCS_PENDING":
            missing = claim.get("missing_documents") or []
            sent = claim.get("reminders_sent") or 0
            add("DOCS_MISSING",
                f"Waiting on {len(missing)} document{'s' if len(missing) != 1 else ''} "
                f"from the customer · reminders {sent}/{REMINDER_LIMIT}", "waiting")
        if status == "CUSTOMER_CONFIRMATION_PENDING":
            add("CUSTOMER_DECIDING", "Customer deciding: claim or keep the no-claim bonus",
                "waiting")
        if status in ("FAST_TRACK_APPROVED", "APPROVED"):
            add("READY_TO_SETTLE", "Approved — settle the payout", "attention")
        if status in ("MANUAL_REVIEW", "SENIOR_REVIEW", "SUBMITTED") and not reasons:
            add("REVIEW", "Needs an officer's decision", "attention")

    next_step = {
        "SUBMITTED": "Triage the claim",
        "DOCS_PENDING": "Wait for documents (SLA reminders run automatically)",
        "MANUAL_REVIEW": ("Decide: approve, reject or ask for more" if has_prices
                          else "Send to a workshop for a verified estimate"),
        "SENIOR_REVIEW": "Senior officer decides",
        "GARAGE_ESTIMATE_PENDING": "Wait for the workshop's estimate",
        "CUSTOMER_CONFIRMATION_PENDING": "Wait for the customer's NCB decision",
        "FAST_TRACK_APPROVED": "Settle the payout",
        "APPROVED": "Settle the payout",
        "REJECT_RECOMMENDED": "Confirm the rejection or override it",
    }.get(status, "Nothing — closed")

    return {
        "owner": owner,
        "level": level,
        "headline": reasons[0]["text"] if reasons else "",
        "reasons": reasons,
        "waiting_hours": waiting,
        "sla": sla,
        "next_step": next_step,
    }


def payout_source(breakdown, estimate):
    """Where the payout number comes from, for the ops case pane."""
    breakdown = breakdown or {}
    if breakdown.get("source") == "garage_estimate":
        return "garage_estimate"
    if breakdown.get("type") == "theft":
        return "insured_value"
    if estimate:
        return "customer_estimate"
    return "none"


def allowed_next(status):
    """Human status moves the transition map allows from here."""
    return sorted(rules.TRANSITIONS.get(status, set()))
