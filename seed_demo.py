"""Seed a rich demo queue for the officer view — one claim per triage rule.

Run AFTER a reset (and after any test suite, since the suites reset the
DB themselves):

    python seed_demo.py

Every case is left UNTOUCHED by the garage — the officer decides each
one by hand (or demonstrates the garage flow live on any of them).
Each row prints the rule it demonstrates so the demo can be narrated.
"""
import json
import urllib.request

BASE = "http://localhost:8000"


def call(path, body=None, method="GET"):
    data = json.dumps(body or {}).encode() if method != "GET" else None
    req = urllib.request.Request(
        BASE + path, method=method, data=data,
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return json.loads(e.read() or b"{}")


DOCS = ["RC", "DRIVING_LICENCE", "PHOTOS", "REPAIR_ESTIMATE"]


def decl(licence=True, alcohol=False, commercial=False, cause="collision"):
    return {"driver_had_valid_licence": licence, "alcohol_involved": alcohol,
            "commercial_use": commercial, "cause": cause}


# (policy, type, incident_date, garage, description, declarations, docs,
#  estimate, scenario label for the printout)
CASES = [
    ("MP-1012", "accident", "2026-12-09", "G-01",
     "Rear bumper scratched in a mall parking lot.",
     decl(), DOCS,
     [{"item": "Rear bumper", "part_type": "plastic", "amount_inr": 8000}],
     "R7 FAST-TRACK: small claim, network garage -> auto-approved on the customer's estimate (officer can still send it to a garage)"),

    ("MP-1006", "accident", "2026-12-10", "G-01",
     "Bumper broken in a parking scrape.",
     decl(), DOCS,
     [{"item": "Front bumper", "part_type": "plastic", "amount_inr": 8000}],
     "R6 NCB ADVISORY: payout (3,000) < no-claim bonus at stake (4,000) -> CUSTOMER_CONFIRMATION_PENDING, customer decides"),

    ("MP-1009", "accident", "2026-12-05", "G-01",
     "Door dented in a tight basement pillar.",
     decl(), DOCS,
     [{"item": "Front door skin", "part_type": "plastic", "amount_inr": 12000}],
     "R7 FAST-TRACK (twin A): filed first of the pair -- clean, auto-approved"),

    ("MP-1009", "accident", "2026-12-07", "G-01",
     "Same door, hit again while parking in the same basement.",
     decl(), DOCS,
     [{"item": "Front door skin", "part_type": "plastic", "amount_inr": 12000}],
     "R5 DUPLICATE: incident within 3 days of twin A on the same policy -> DUPLICATE_SUSPECTED -> MANUAL_REVIEW"),

    ("MP-1002", "accident", "2026-12-02", "G-02",
     "Fender damaged on the outer ring road; reported late.",
     decl(), DOCS,
     [{"item": "Front fender", "part_type": "metal", "amount_inr": 20000}],
     "R5 LATE INTIMATION: reported 10 days after the incident (limit 7) -> MANUAL_REVIEW"),

    ("MP-1007", "glass", "2026-12-08", "G-01",
     "Windscreen chipped by a flying stone on the expressway, new car.",
     decl(cause="glass"), DOCS,
     [{"item": "Windscreen", "part_type": "glass", "amount_inr": 15000}],
     "R5 EARLY CLAIM: incident 8 days after the policy started (limit 15) -> MANUAL_REVIEW"),

    ("MP-1003", "accident", "2026-12-06", "G-01",
     "Side panel and door crumpled by an auto rickshaw.",
     decl(), DOCS,
     [{"item": "Side panel", "part_type": "metal", "amount_inr": 45000}],
     "R8 MANUAL REVIEW: payout above the 25,000 fast-track limit, no other flags -> human decides"),

    ("MP-1011", "accident", "2026-12-08", "G-01",
     "Bonnet and headlight damaged by a falling branch.",
     decl(), ["RC"],
     [{"item": "Bonnet", "part_type": "metal", "amount_inr": 45000}],
     "R3 DOCS PENDING: driving licence / photos / repair estimate not received yet -> DOCS_PENDING"),

    ("MP-1010", "theft", "2026-12-08", "G-01",
     "Car stolen from outside the apartment; FIR filed.",
     decl(), ["RC", "DRIVING_LICENCE", "FIR", "BOTH_KEYS"],
     [],
     "R4 SENIOR REVIEW: every theft goes to senior review (payout = IDV)"),

    ("MP-1001", "accident", "2026-12-07", "G-01",
     "Front end crushed in a highway pile-up; major sheet metal work.",
     decl(), DOCS,
     [{"item": "Front assembly + chassis work", "part_type": "metal", "amount_inr": 160000}],
     "R4 SENIOR REVIEW (HIGH_VALUE): payout above 1 lakh -> senior eyes (zero-dep add-on waives depreciation)"),

    ("MP-1004", "accident", "2026-12-09", "G-01",
     "Kerb impact after losing control; driver was over the limit.",
     decl(alcohol=True), DOCS,
     [{"item": "Wheel + suspension", "part_type": "metal", "amount_inr": 30000}],
     "R2 EXCLUSION: alcohol involved -> REJECT_RECOMMENDED (a human confirms, never auto-rejected)"),

    ("MP-1005", "accident", "2026-12-05", "G-01",
     "Hit a divider; policy had expired the week before.",
     decl(), DOCS,
     [{"item": "Front bumper + grille", "part_type": "plastic", "amount_inr": 25000}],
     "R1 POLICY INACTIVE: incident after the policy ended -> REJECT_RECOMMENDED"),
]


def main():
    call("/api/admin/reset", {}, "POST")
    print(f"{'claim':<9}{'policy':<9}{'status':<30}{'flags':<38}scenario")
    print("-" * 150)
    for (policy, ctype, incident, garage, desc, declarations, docs,
         estimate, label) in CASES:
        c = call("/api/claims", {
            "policy_no": policy, "claim_type": ctype,
            "incident_date": incident, "garage_id": garage,
            "description": desc, "declarations": declarations,
            "documents_submitted": docs, "estimate": estimate,
        }, "POST")
        if "claim_id" not in c:
            print(f"!! {policy}: {c}")
            continue
        flags = ",".join(c.get("flags") or []) or "-"
        print(f"{c['claim_id']:<9}{policy:<9}{c['status']:<30}{flags:<38}{label.split(':')[0]}")
    print()
    print("Officer queue is ready: every case above is UNTOUCHED by the garage.")
    print("Narrate from the printed rules, or demo the garage flow live on any claim.")


if __name__ == "__main__":
    main()
