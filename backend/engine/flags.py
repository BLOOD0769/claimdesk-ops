"""B2 flags (ops playbook) — pure code, no LLM, no I/O.

Computed for EVERY new claim, even ones R1/R2 will reject: the flags
describe the claim, they don't depend on the triage outcome. NCB_ADVISORY
is deliberately absent here — it is set by triage rule R6 only.
"""
from datetime import date, timedelta

EARLY_DAYS = 15          # incident within 15 days of policy start
LATE_DAYS = 7            # reported more than 7 days after the incident
DUPLICATE_WINDOW_DAYS = 3  # another claim on the policy within 3 days (inclusive)
TOTAL_LOSS_SHARE = 0.75  # gross estimate above 75% of IDV
HIGH_VALUE_INR = 100_000  # estimated payout above one lakh
ZERO_DEP_LIMIT = 2       # zero-dep add-on covers the first 2 approved claims


def _d(value):
    """ISO date string -> date."""
    if isinstance(value, date):
        return value
    return date.fromisoformat(str(value)[:10])


def compute_flags(policy, claim_type, incident_date, reported_at,
                  gross_estimate_inr, estimated_payable_inr,
                  prior_approved, duplicate_count):
    """Return the B2 flags in canonical (playbook table) order."""
    flags = []
    incident = _d(incident_date)
    start = _d(policy["start_date"])
    end = _d(policy["end_date"])
    reported_day = _d(reported_at)

    # Reported suspiciously soon after the policy started.
    if incident < start + timedelta(days=EARLY_DAYS):
        flags.append("EARLY_CLAIM")

    # Told us late: the report date is more than 7 days after the incident.
    if (reported_day - incident).days > LATE_DAYS:
        flags.append("LATE_INTIMATION")

    # Another claim on the same policy around the same date.
    if duplicate_count > 0:
        flags.append("DUPLICATE_SUSPECTED")

    # Near total loss (never for theft — a theft payout IS the IDV by rule).
    idv = int(policy["idv_inr"])
    if claim_type != "theft" and gross_estimate_inr > TOTAL_LOSS_SHARE * idv:
        flags.append("TOTAL_LOSS_CANDIDATE")

    # Big money needs senior eyes — measured on the PAYOUT (post-depreciation,
    # post-deductible), not the gross estimate.
    if (estimated_payable_inr or 0) > HIGH_VALUE_INR:
        flags.append("HIGH_VALUE")

    # The add-on is spent: this is the 3rd+ claim riding on zero-dep.
    if policy["zero_dep_addon"] and prior_approved >= ZERO_DEP_LIMIT:
        flags.append("ZERO_DEP_EXHAUSTED")

    return flags
