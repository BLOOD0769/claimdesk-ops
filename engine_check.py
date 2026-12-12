"""Verify the payout engine against the hand-verified oracle."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent / "backend"))

from engine.payout import compute_payout  # noqa: E402

POLICIES = {p["policy_no"]: p for p in
            json.load(open("data/policies.json", encoding="utf-8"))["policies"]}
PRACTICE = {c["claim_id"]: c for c in
            json.load(open("data/practice_claims.json", encoding="utf-8"))["claims"]}
SEED = {c["claim_id"]: c for c in
        json.load(open("data/seed_claims.json", encoding="utf-8"))["claims"]}

PASS = 0
FAIL = 0


def check(name, got, want):
    global PASS, FAIL
    if got == want:
        PASS += 1
        print(f"  PASS  {name}: {got}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}: got {got}, want {want}")


print("== practice claims (Part A payout only) ==")

# PC-1: no zero-dep; plastic 50%, paint 25%, labour 0% -> 7750 - 1000 = 6750
b = compute_payout(POLICIES["MP-1006"], "accident", "2026-12-01",
                   PRACTICE["PC-1"]["estimate"], prior_approved=0)
check("PC-1 payable", b["estimated_payable_inr"], 6750)
check("PC-1 line count", len(b["lines"]), 3)
check("PC-1 plastic dep", b["lines"][0]["depreciation_inr"], 3500)

# PC-2: metal at 14 months -> 10%; payout computed even with docs missing
b = compute_payout(POLICIES["MP-1012"], "accident", "2026-12-03",
                   PRACTICE["PC-2"]["estimate"], prior_approved=0)
check("PC-2 payable", b["estimated_payable_inr"], 11850)
check("PC-2 metal rate", b["lines"][0]["depreciation_percent"], 10)

# PC-3: zero-dep, 0 prior approved -> no depreciation -> 9000
b = compute_payout(POLICIES["MP-1003"], "accident", "2026-11-01",
                   PRACTICE["PC-3"]["estimate"], prior_approved=0)
check("PC-3 payable", b["estimated_payable_inr"], 9000)
check("PC-3 zero-dep applied", b["zero_dep_applied"], True)
check("PC-3 plastic rate 0", b["lines"][0]["depreciation_percent"], 0)

# PC-4: metal at 46 months -> 25% -> 34500
b = compute_payout(POLICIES["MP-1004"], "accident", "2026-11-20",
                   PRACTICE["PC-4"]["estimate"], prior_approved=0)
check("PC-4 payable", b["estimated_payable_inr"], 34500)
check("PC-4 metal rate", b["lines"][0]["depreciation_percent"], 25)

# PC-5: theft -> IDV - 1000 = 399000, estimate lines ignored
b = compute_payout(POLICIES["MP-1011"], "theft", "2026-10-15",
                   PRACTICE["PC-5"]["estimate"], prior_approved=0)
check("PC-5 payable", b["estimated_payable_inr"], 399000)
check("PC-5 type", b["type"], "theft")

# PC-7: glass 0% -> 3300
b = compute_payout(POLICIES["MP-1011"], "glass", "2026-10-25",
                   PRACTICE["PC-7"]["estimate"], prior_approved=0)
check("PC-7 payable", b["estimated_payable_inr"], 3300)

print()
print("== seed claim proofs ==")

# CL-0110: 79 completed months -> metal 40% -> 9800
b = compute_payout(POLICIES["MP-1011"], "accident", "2026-12-04",
                   SEED["CL-0110"]["estimate"], prior_approved=0)
check("CL-0110 payable", b["estimated_payable_inr"], 9800)
check("CL-0110 metal rate", b["lines"][0]["depreciation_percent"], 40)

# CL-0103: no zero-dep -> 5875
b = compute_payout(POLICIES["MP-1002"], "accident", "2026-06-03",
                   SEED["CL-0103"]["estimate"], prior_approved=0)
check("CL-0103 payable", b["estimated_payable_inr"], 5875)

# CL-0106 flood: plastic x2 @50% + labour -> 26500
b = compute_payout(POLICIES["MP-1004"], "flood", "2026-11-02",
                   SEED["CL-0106"]["estimate"], prior_approved=0)
check("CL-0106 payable", b["estimated_payable_inr"], 26500)

print()
print("== edge rules ==")

# MP-1008 zero-dep trap: 2 approved claims already -> normal depreciation
b = compute_payout(POLICIES["MP-1008"], "accident", "2026-12-10",
                   [{"item": "Door", "part_type": "metal", "amount_inr": 10000}],
                   prior_approved=2)
check("MP-1008 trap: zero-dep exhausted", b["zero_dep_applied"], False)
check("MP-1008 trap: metal 20% at ~24mo", b["lines"][0]["depreciation_percent"], 10)
check("MP-1008 trap: payable", b["estimated_payable_inr"], 8000)

# Completed-months boundary: registered 15 Mar -> NOT a month old on 14 Apr
from engine.payout import completed_months  # noqa: E402
check("boundary 14 Apr", completed_months("2026-03-15", "2026-04-14"), 0)
check("boundary 15 Apr", completed_months("2026-03-15", "2026-04-15"), 1)

# Clamp: negative payout floors at 0
b = compute_payout(POLICIES["MP-1009"], "glass", "2026-12-01",
                   [{"item": "Glass", "part_type": "glass", "amount_inr": 500}],
                   prior_approved=0)
check("clamp floor 0", b["estimated_payable_inr"], 0)

# Cap: payout above IDV is capped
big_policy = dict(POLICIES["MP-1009"], idv_inr=5000)
b = compute_payout(big_policy, "glass", "2026-12-01",
                   [{"item": "Glass", "part_type": "glass", "amount_inr": 50000}],
                   prior_approved=0)
check("cap at IDV", b["estimated_payable_inr"], 5000)
check("cap flag", b["capped_at_idv"], True)
check("idv surfaced when capped", b.get("idv_inr"), 5000)

print()
print(f"RESULT: {PASS} passed, {FAIL} failed")
sys.exit(1 if FAIL else 0)
