"""Part A payout engine (rules M-2 to M-5) — pure code, no LLM, no I/O.

Computes the estimated payable amount and a line-by-line breakdown that
the customer can read. Every number here is tested against the
hand-verified oracle (PC-1, PC-2, PC-4, PC-5, PC-7 and seed CL-0110) in
engine_check.py.
"""
from datetime import date
from decimal import Decimal, ROUND_HALF_UP

DEDUCTIBLE_INR = 1000

# M-4: fixed depreciation rates by part type (percent).
FIXED_RATES = {
    "plastic": 50,
    "rubber": 50,
    "fibreglass": 30,
    "glass": 0,
    "paint": 25,
    "labour": 0,
}

# M-4: metal depreciation depends on the car's age in completed months.
METAL_BANDS = [
    (6, 0),
    (12, 5),
    (24, 10),
    (36, 15),
    (48, 25),
    (60, 35),
]
METAL_TOP_RATE = 40  # more than 60 months


def completed_months(first_reg_date, incident_date):
    """Full months from first registration to the incident. A month counts
    only when the day of the month has been reached (M-4 worked example:
    registered 15 Mar -> 1 month old on 15 Apr, not on 14 Apr)."""
    if isinstance(first_reg_date, str):
        y, m, d = (int(x) for x in first_reg_date.split("-"))
        first_reg_date = date(y, m, d)
    if isinstance(incident_date, str):
        y, m, d = (int(x) for x in incident_date.split("-"))
        incident_date = date(y, m, d)
    months = (incident_date.year - first_reg_date.year) * 12 + \
             (incident_date.month - first_reg_date.month)
    if incident_date.day < first_reg_date.day:
        months -= 1
    return max(0, months)


def metal_rate(months):
    for cap, rate in METAL_BANDS:
        if months <= cap:
            return rate
    return METAL_TOP_RATE


def part_rate(part_type, months):
    """Depreciation percent for one estimate line (0 for 'total' lines on
    non-theft claims — write-off lines aren't depreciated; assumption
    logged in the product note)."""
    if part_type == "metal":
        return metal_rate(months)
    return FIXED_RATES.get(part_type, 0)


def _rupees(x):
    """Round half-up to the nearest rupee."""
    return int(Decimal(str(x)).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _first_registration(policy):
    """Accept both the kit's nested shape (vehicle.first_registration_date)
    and the database's flattened shape."""
    if "first_registration_date" in policy:
        return policy["first_registration_date"]
    return policy["vehicle"]["first_registration_date"]


def compute_payout(policy, claim_type, incident_date, estimate, prior_approved):
    """Compute the payout estimate and a customer-readable breakdown.

    policy          dict with idv_inr, zero_dep_addon (bool/int)
    claim_type      accident | theft | flood | glass
    incident_date   YYYY-MM-DD
    estimate        [{item, part_type, amount_inr}, ...]
    prior_approved  count of already-approved claims this policy year (M-5)

    Returns a dict: estimated_payable_inr + breakdown.
    """
    idv = int(policy["idv_inr"])

    # --- Theft (M-2): the payout is the IDV minus the deductible.
    # Estimate lines are irrelevant here.
    if claim_type == "theft":
        payable = max(0, idv - DEDUCTIBLE_INR)
        return {
            "type": "theft",
            "lines": [{
                "item": "Theft of the insured vehicle",
                "part_type": "total",
                "amount_inr": idv,
                "depreciation_percent": 0,
                "depreciation_inr": 0,
                "payable_inr": idv,
            }],
            "zero_dep_applied": None,
            "gross_estimate_inr": idv,
            "total_depreciation_inr": 0,
            "deductible_inr": DEDUCTIBLE_INR,
            "estimated_payable_inr": payable,
            "idv_inr": idv,  # the customer needs their IDV to read a theft payout
            "capped_at_idv": False,
        }

    # --- M-5: zero-dep add-on, first 2 approved claims in the policy year.
    zero_dep_applies = bool(policy["zero_dep_addon"]) and prior_approved < 2

    months = completed_months(_first_registration(policy), incident_date)
    lines = []
    gross_after_dep = 0
    gross_total = 0
    total_dep = 0
    for line in estimate or []:
        amount = int(line.get("amount_inr", 0))
        rate = 0 if zero_dep_applies else part_rate(line.get("part_type", ""), months)
        dep = _rupees(amount * rate / 100)
        payable_line = amount - dep
        gross_total += amount
        total_dep += dep
        gross_after_dep += payable_line
        lines.append({
            "item": line.get("item", ""),
            "part_type": line.get("part_type", ""),
            "amount_inr": amount,
            "depreciation_percent": rate,
            "depreciation_inr": dep,
            "payable_inr": payable_line,
        })

    # Payout formula: sum of lines after depreciation, minus the
    # deductible, kept between 0 and the IDV.
    payable = gross_after_dep - DEDUCTIBLE_INR
    capped = False
    if payable > idv:
        payable = idv
        capped = True
    payable = max(0, _rupees(payable))

    breakdown = {
        "type": "repair",
        "zero_dep_applied": zero_dep_applies,
        "lines": lines,
        "gross_estimate_inr": gross_total,
        "total_depreciation_inr": total_dep,
        "deductible_inr": DEDUCTIBLE_INR,
        "estimated_payable_inr": payable,
        "capped_at_idv": capped,
    }
    if capped:
        # Only surface the IDV when it actually shapes the payout.
        breakdown["idv_inr"] = idv
    return breakdown
