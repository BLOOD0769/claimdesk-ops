"""B3 triage — rules R1 to R8, FIRST MATCH WINS. Pure code, no I/O.

Each rule returns (status, extra_flags, reason). The reason is the ops
audit wording, e.g. "R7: payout ₹6,750 ≤ ₹25,000 at a network garage ->
fast track" — the engine event stores it, so every automated decision
shows its work.
"""
from datetime import date

FAST_TRACK_LIMIT_INR = 25_000

# M-6: causes that are never covered (mechanical/electrical breakdown,
# wear and tear). Every other cause in rules.CAUSES is covered.
EXCLUSION_CAUSES = {"mechanical_breakdown", "wear_and_tear"}

# R4 promotion flags — any one of these goes to senior review.
SENIOR_FLAGS = ("TOTAL_LOSS_CANDIDATE", "HIGH_VALUE")
# R5 promotion flags — any one of these goes to manual review.
REVIEW_FLAGS = ("EARLY_CLAIM", "LATE_INTIMATION", "DUPLICATE_SUSPECTED")


def _d(value):
    if isinstance(value, date):
        return value
    return date.fromisoformat(str(value)[:10])


def policy_active_on(policy, incident_date):
    """M-7: the policy covers the incident only inside its year,
    inclusive on both ends."""
    return _d(policy["start_date"]) <= _d(incident_date) <= _d(policy["end_date"])


def find_exclusion(declarations):
    """M-6: return a human-readable exclusion, or None if clean."""
    d = declarations or {}
    if d.get("driver_had_valid_licence") is False:
        return "no valid driving licence"
    if d.get("alcohol_involved"):
        return "alcohol or drugs involved"
    if d.get("commercial_use"):
        return "commercial use (the policy is private car)"
    cause = d.get("cause")
    if cause in EXCLUSION_CAUSES:
        return cause.replace("_", " ") + " is not covered"
    return None


def ncb_stake_inr(policy):
    """M-9: the no-claim bonus the customer would lose by claiming,
    rounded to the rupee."""
    percent = policy["ncb_percent"] or 0
    premium = policy["base_od_premium_inr"] or 0
    return round(percent * premium / 100)


def triage(policy, incident_date, declarations, claim_type, missing_documents,
           flags, estimated_payable_inr, garage_network):
    """R1 -> R8, first match wins. Returns (status, extra_flags, reason).

    estimated_payable_inr=None means the customer filed NO prices (the
    wizard no longer asks for them — the workshop prices the repair).
    An unpriced claim must never be auto-approved (R7 at Rs 0) nor hit
    the NCB advisory (R6 against a Rs 0 payout): it goes to MANUAL_REVIEW
    so the officer involves a garage. Callers that do pass a number get
    exactly the old behaviour."""
    unpriced = estimated_payable_inr is None
    payable = estimated_payable_inr or 0
    rupees = f"Rs {payable:,}"

    # R1 — the policy wasn't active on the day of the incident.
    if not policy_active_on(policy, incident_date):
        return ("REJECT_RECOMMENDED", ["POLICY_INACTIVE"],
                f"R1: incident {incident_date} is outside the policy period "
                f"{policy['start_date']} to {policy['end_date']} -> recommend rejection")

    # R2 — an exclusion declaration. Never auto-notified: a human confirms.
    exclusion = find_exclusion(declarations)
    if exclusion:
        return ("REJECT_RECOMMENDED", ["EXCLUSION"],
                f"R2: {exclusion} -> recommend rejection")

    # R3 — the playbook's documents aren't there yet.
    if missing_documents:
        return ("DOCS_PENDING", [], "R3: waiting for " + ", ".join(missing_documents))

    # R4 — theft, near write-off, or big money: senior eyes.
    if claim_type == "theft":
        return ("SENIOR_REVIEW", [], "R4: every theft claim goes to senior review")
    for flag in SENIOR_FLAGS:
        if flag in flags:
            return ("SENIOR_REVIEW", [],
                    f"R4: {flag.lower()} (estimated payout {rupees}) -> senior review")

    # R5 — smells wrong: early, late or duplicated.
    for flag in REVIEW_FLAGS:
        if flag in flags:
            return ("MANUAL_REVIEW", [], f"R5: {flag.lower()} -> manual review")

    # R6 — the customer should decide: claiming costs more NCB than it pays.
    # A Rs 0 payable (zero-priced line, prices under the deductible) is
    # nonsense here — no honest advisory can be offered on it.
    stake = ncb_stake_inr(policy)
    if not unpriced and payable > 0 and stake > 0 and payable < stake:
        return ("CUSTOMER_CONFIRMATION_PENDING", ["NCB_ADVISORY"],
                f"R6: payout {rupees} is less than the no-claim bonus at stake "
                f"(Rs {stake:,}) -> customer decides")

    # R7 — small claim at a cashless network garage: approve automatically.
    # payable > 0 is the guard: an auto-approval needs a REAL price — a
    # zero-payable claim must never fast-track.
    if not unpriced and 0 < payable <= FAST_TRACK_LIMIT_INR and garage_network:
        return ("FAST_TRACK_APPROVED", [],
                f"R7: payout {rupees} <= Rs {FAST_TRACK_LIMIT_INR:,} at a "
                f"network garage -> fast track")

    # R8 — everything else needs a human.
    if unpriced:
        return ("MANUAL_REVIEW", [],
                "R8: no repair prices on the claim yet -> manual review; "
                "send it to a workshop for a verified estimate")
    if payable <= 0:
        return ("MANUAL_REVIEW", [],
                "R8: the filed prices don't add up to a payable amount "
                "after deductions -> manual review")
    return ("MANUAL_REVIEW", [],
            f"R8: payout {rupees} above the fast-track limit -> manual review")
