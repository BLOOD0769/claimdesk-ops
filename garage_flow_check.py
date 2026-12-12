"""Verify the garage estimate flow end-to-end via the API.

Flow: claim files -> MANUAL_REVIEW -> ops verifies docs & sends it to a
garage -> GARAGE_ESTIMATE_PENDING -> garage sees the job in THEIR portal
-> garage submits itemised at-market lines -> engine re-runs Part A on
those numbers -> claim back to MANUAL_REVIEW with the verified payout,
customer sees the garage-sourced note, fraud tripwire fires on big gaps.
"""
import json
import sqlite3
import time
import urllib.error
import urllib.request

BASE = "http://localhost:8000"
OPS = {"Content-Type": "application/json", "X-Ops-Key": "claims-ops-2026"}
GAR = {"Content-Type": "application/json", "X-Garage-Id": "G-01"}
NOKEY = {"Content-Type": "application/json"}
results = []


def check(name, ok, note=""):
    results.append((name, ok, note))
    print(("PASS" if ok else "FAIL"), "-", name, ("| " + note if note else ""))


def call(path, body=None, method="GET", headers=None):
    h = headers if headers is not None else OPS
    req = urllib.request.Request(
        BASE + path, method=method,
        data=json.dumps(body or {}).encode() if method != "GET" else None,
        headers=h)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw or b"{}")
        except Exception:
            return e.code, {}


def events(claim_id):
    conn = sqlite3.connect("claimdesk.db")
    try:
        return [dict(zip(("id", "claim_id", "at", "actor", "action", "detail", "detail_public"), r))
                for r in conn.execute(
                    "SELECT * FROM claim_events WHERE claim_id = ? ORDER BY id", (claim_id,))]
    finally:
        conn.close()


def notif_templates(claim_id):
    conn = sqlite3.connect("claimdesk.db")
    try:
        return [r[0] for r in conn.execute(
            "SELECT template FROM notifications WHERE claim_id = ? ORDER BY id", (claim_id,))]
    finally:
        conn.close()


call("/api/admin/reset", {}, "POST")
time.sleep(0.3)

# A claim with real damage: MP-1006 (car is 89 months old -> metal dep 40%,
# IDV 380k so no total-loss), big enough that R7 doesn't fast-track it:
# metal 45000x0.60 + paint 8000x0.75 - 1000 deductible = 32000 > 25000.
s, c = call("/api/claims", {
    "policy_no": "MP-1006", "claim_type": "accident",
    "incident_date": "2026-12-10", "garage_id": "G-01",
    "description": "Side panel and door dented in a parking scrape.",
    "declarations": {"driver_had_valid_licence": True, "alcohol_involved": False,
                     "commercial_use": False, "cause": "collision"},
    "documents_submitted": ["RC", "DRIVING_LICENCE", "PHOTOS", "REPAIR_ESTIMATE"],
    "estimate": [{"item": "Side panel", "part_type": "metal", "amount_inr": 45000},
                 {"item": "Paint", "part_type": "paint", "amount_inr": 8000}],
}, "POST")
cid = c["claim_id"]
check("1 claim files to MANUAL_REVIEW (payout above fast-track)",
      c.get("status") == "MANUAL_REVIEW", f"{c.get('status')} payable={c.get('estimated_payable_inr')}")

# 2. the portal is open (demo mode); X-Garage-Id scopes, it doesn't auth
s, _ = call("/api/garage/jobs", headers=NOKEY)
check("2a garage jobs open without key (demo)", s == 404, str(s))  # no id -> unknown garage
s, r = call("/api/garage/jobs", headers={**GAR, "X-Garage-Id": "G-99"})
check("2b unknown workshop -> 404 (scoping, not auth)", s == 404, str(s))
s, g2 = call("/api/garage/jobs", headers={**GAR, "X-Garage-Id": "G-02"})
check("2c valid workshop, no key -> 200 (open demo)",
      s == 200 and g2.get("garage", {}).get("garage_id") == "G-02", str(s))
# (2c) the ops-side request endpoint is open — proven in step 4 below,
# which calls it without any special headers.

# 3. garage-request only from MANUAL_REVIEW / SENIOR_REVIEW
# CL-0115 is seeded MANUAL_REVIEW — exactly the verified-claim state.
s, r = call("/api/claims/CL-0115/garage-request",
            {"garage_id": "G-02", "note": "Check the alignment."}, "POST")
check("3a request from MANUAL_REVIEW works", s == 200, str(s))
s, r = call("/api/claims/CL-0115", method="PATCH", body={"status": "GARAGE_ESTIMATE_PENDING"})
check("3b plain PATCH cannot set GARAGE_ESTIMATE_PENDING", s == 409,
      f"{s} {r.get('error', {}).get('code', '')}")
s, r = call("/api/claims/CL-0115/garage-request", {"garage_id": "G-02"}, "POST")
check("3c double-request blocked (already pending)", s == 409, str(s))

# 4. send OUR claim to G-01 — with NO auth headers at all, proving the
# ops side is open in demo mode (2c)
s, det = call(f"/api/claims/{cid}/garage-request",
              {"garage_id": "G-01", "note": "Please check the panel alignment too."},
              "POST", NOKEY)
check("4a sent for estimate -> GARAGE_ESTIMATE_PENDING",
      det["claim"]["status"] == "GARAGE_ESTIMATE_PENDING", det["claim"]["status"])
check("4b request payload stored with garage name",
      det["claim"]["garage_request"]["garage_name"] == "Silk Board Motors"
      and det["claim"]["garage_request"]["estimate"] is None)
check("4c customer timeline told (public wording)",
      "with Silk Board Motors" in events(cid)[-1]["detail_public"])
check("4d ops notified", "GARAGE_REQUESTED" in notif_templates(cid))

# 5. G-02 must not see G-01's job; G-01 must
s, g2 = call("/api/garage/jobs", headers={**GAR, "X-Garage-Id": "G-02"})
check("5a other workshop's queue does not include the job",
      all(j["claim_id"] != cid for j in g2["jobs"]))
s, g1 = call("/api/garage/jobs", headers=GAR)
job = next((j for j in g1["jobs"] if j["claim_id"] == cid), None)
check("5b job in the right workshop's queue", job is not None)
check("5c garage sees car + damage but NO payout/IDV/premium fields",
      job is not None and "estimated_payable_inr" not in job
      and "payout_breakdown" not in job and all("idv" not in k for k in job))

# 6. validation of garage lines
s, r = call(f"/api/garage/jobs/{cid}/estimate", {"lines": []}, "POST", GAR)
check("6a empty lines -> 400", s == 400, str(s))
s, r = call(f"/api/garage/jobs/{cid}/estimate",
            {"lines": [{"item": "Panel", "part_type": "wood", "amount_inr": 100}]},
            "POST", GAR)
check("6b unknown part_type -> 400", s == 400, str(s))
s, r = call(f"/api/garage/jobs/{cid}/estimate",
            {"lines": [{"item": "Panel", "part_type": "metal", "amount_inr": -5}]},
            "POST", GAR)
check("6c non-positive amount -> 400", s == 400, str(s))
s, r = call(f"/api/garage/jobs/{cid}/estimate",
            {"lines": [{"item": "Panel", "part_type": "metal", "amount_inr": 8000}]},
            "POST", headers={**GAR, "X-Garage-Id": "G-09"})
check("6d wrong workshop cannot price another's job -> 404", s == 404, str(s))

# 7. the real estimate: market price higher than customer's guess
s, r = call(f"/api/garage/jobs/{cid}/estimate", {
    "lines": [{"item": "Side panel (verified dent repair)", "part_type": "metal", "amount_inr": 14000},
              {"item": "Door beading", "part_type": "rubber", "amount_inr": 1500},
              {"item": "Paint & finish", "part_type": "paint", "amount_inr": 3500},
              {"item": "R&I labour", "part_type": "labour", "amount_inr": 2500}],
    "note": "Panel beading also damaged; found during inspection.",
}, "POST", GAR)
check("7a estimate accepted -> back to MANUAL_REVIEW",
      r.get("status") == "MANUAL_REVIEW", str(r.get("status")))
check("7b engine priced the payout on garage numbers",
      r.get("estimated_payable_inr", 0) > 0, f"payable={r.get('estimated_payable_inr')}")
check("7c workshop total echoed", r.get("total_inr") == 21500, str(r.get("total_inr")))
s, det = call(f"/api/claims/{cid}")
gr = det["claim"]["garage_request"]
check("7d request stores the garage lines + note + timestamp",
      len(gr["estimate"]) == 4 and gr["submitted_at"] and "beading" in gr["note"])
check("7e payout breakdown sourced from garage estimate",
      det["payout_breakdown"]["source"] == "garage_estimate"
      and det["payout_breakdown"]["gross_estimate_inr"] == 21500,
      f"payable={det['estimated_payable_inr']}")
check("7f fraud tripwire: 21500 vs 11000 customer estimate -> REVIEW_FLAG",
      any(e["action"] == "REVIEW_FLAG" for e in events(cid)))
check("7g ops notified of the estimate", "GARAGE_ESTIMATE" in notif_templates(cid))
check("7h customer told in plain words",
      any("garage shared a detailed repair estimate" in e["detail_public"].lower()
          for e in events(cid)))

# 8. double submission blocked
s, r = call(f"/api/garage/jobs/{cid}/estimate",
            {"lines": [{"item": "X", "part_type": "metal", "amount_inr": 100}]},
            "POST", GAR)
check("8 double-submit -> 409", s == 409, str(s))

# 9. customer view still safe: no garage_request blob, no internal
# policy fields (their own policy_no is fine — they typed it for
# two-factor). Review-flag internals and NCB/IDV must not leak.
s, cust = call(f"/api/customer/claims/{cid}?policy_no=MP-1006", headers=NOKEY)
blob = json.dumps(cust)
leaked = [k for k in ("garage_request", "flags", "base_od_premium", "ncb_percent",
                      "declarations", "X-Garage") if k in blob]
# idv: the customer's own payout breakdown may SAY capped_at_idv (they see
# the cap explanation) but must never carry the raw IDV number.
raw_idv = "380000" in blob
check("9 customer view exposes no garage/underwriting internals",
      not leaked and not raw_idv, f"{leaked} raw_idv={raw_idv}")

# 10. officer finalises with the verified numbers
s, r = call(f"/api/claims/{cid}", method="PATCH",
            body={"status": "APPROVED", "reason": "Garage-verified estimate; approved."})
check("10 officer approves on verified numbers",
      s == 200 and r["claim"]["approved_amount_inr"] == det["estimated_payable_inr"],
      f"approved={r['claim']['approved_amount_inr']}")

# ---- 11. THE USER'S FLOW: small claim the engine auto-decided, ops still
# sends it for a garage estimate and the payout follows the garage numbers.
# MP-1006 + 8000 bumper -> engine prices ~3000 < NCB at stake -> CCP.
# Incident 12-06: outside the 3-day duplicate window of claim 1 (12-10)
# and only 6 days before the report (under the 7-day late line).
s, c2 = call("/api/claims", {
    "policy_no": "MP-1006", "claim_type": "accident",
    "incident_date": "2026-12-06", "garage_id": "G-01",
    "description": "Bumper broken in a parking scrape.",
    "declarations": {"driver_had_valid_licence": True, "alcohol_involved": False,
                     "commercial_use": False, "cause": "collision"},
    "documents_submitted": ["RC", "DRIVING_LICENCE", "PHOTOS", "REPAIR_ESTIMATE"],
    "estimate": [{"item": "Front bumper", "part_type": "plastic", "amount_inr": 8000}],
}, "POST")
cid2 = c2["claim_id"]
check("11a small claim auto-decided by engine (not manual review)",
      c2["status"] in ("CUSTOMER_CONFIRMATION_PENDING", "FAST_TRACK_APPROVED",
                       "DOCS_PENDING"), f"{c2['status']} payable={c2['estimated_payable_inr']}")
s, r = call(f"/api/claims/{cid2}/garage-request", {"garage_id": "G-01"}, "POST")
check("11b ops CAN send it for a garage estimate anyway",
      s == 200 and r["claim"]["status"] == "GARAGE_ESTIMATE_PENDING", f"{s} {r.get('claim', {}).get('status')}")
s, r = call(f"/api/garage/jobs/{cid2}/estimate", {
    "lines": [{"item": "Front bumper (OEM, painted)", "part_type": "plastic", "amount_inr": 11000},
              {"item": "R&I labour", "part_type": "labour", "amount_inr": 1500}],
}, "POST", GAR)
check("11c garage estimate accepted, claim back to MANUAL_REVIEW",
      r.get("status") == "MANUAL_REVIEW", str(r.get("status")))
s, det2 = call(f"/api/claims/{cid2}")
check("11d payout now follows the GARAGE numbers, not the customer's",
      det2["payout_breakdown"]["source"] == "garage_estimate"
      and det2["payout_breakdown"]["gross_estimate_inr"] == 12500,
      f"payable={det2['estimated_payable_inr']}")

# 12. closed claims can't go for an estimate
s, r = call(f"/api/claims/{cid2}", method="PATCH",
            body={"status": "REJECT_RECOMMENDED"})
s, r = call(f"/api/claims/{cid2}", method="PATCH", body={"status": "REJECTED"})
s, r = call(f"/api/claims/{cid2}/garage-request", {"garage_id": "G-01"}, "POST")
check("12 rejected (terminal) claim -> garage-request 409", s == 409, str(s))

# ---- 13. THE USER'S MISMATCH: approve BEFORE the garage weighs in (the
# engine prices an empty estimate at 0), then the workshop re-prices, the
# officer re-approves and settles -- the customer must see the VERIFIED
# number, not the stale 0.
s, c3 = call("/api/claims", {
    "policy_no": "MP-1006", "claim_type": "accident",
    "incident_date": "2026-12-02", "garage_id": "G-01",
    "description": "Scratched the bumper; garage will send the estimate.",
    "declarations": {"driver_had_valid_licence": True, "alcohol_involved": False,
                     "commercial_use": False, "cause": "collision"},
    "documents_submitted": ["RC", "DRIVING_LICENCE", "PHOTOS", "REPAIR_ESTIMATE"],
    "estimate": [],
}, "POST")
cid3 = c3["claim_id"]
check("13a no-lines claim files at payable 0", c3["estimated_payable_inr"] == 0,
      str(c3["estimated_payable_inr"]))
s, r = call(f"/api/claims/{cid3}", method="PATCH", body={"status": "APPROVED"})
check("13b officer approves -> approved captures 0 (as it was then)",
      r["claim"]["approved_amount_inr"] == 0, str(r["claim"]["approved_amount_inr"]))
call(f"/api/claims/{cid3}/garage-request", {"garage_id": "G-01"}, "POST")
s, r = call(f"/api/garage/jobs/{cid3}/estimate", {
    "lines": [{"item": "Rear bumper", "part_type": "plastic", "amount_inr": 7000}],
}, "POST", GAR)
check("13c garage re-prices to 7000 -> payable 2500",
      r.get("status") == "MANUAL_REVIEW" and r.get("estimated_payable_inr") == 2500,
      f"{r.get('status')} payable={r.get('estimated_payable_inr')}")
s, r = call(f"/api/claims/{cid3}", method="PATCH", body={"status": "APPROVED"})
check("13d RE-approval refreshes approved to the verified 2500 (was the bug: stayed 0)",
      r["claim"]["approved_amount_inr"] == 2500, str(r["claim"]["approved_amount_inr"]))
s, r = call(f"/api/claims/{cid3}", method="PATCH", body={"status": "SETTLED"})
check("13e settle keeps the verified amount",
      r["claim"]["approved_amount_inr"] == 2500, str(r["claim"]["approved_amount_inr"]))
s, cust3 = call(f"/api/customer/claims/{cid3}?policy_no=MP-1006")
check("13f customer payout matches the officer's number",
      cust3["approved_amount_inr"] == 2500 and cust3["estimated_payable_inr"] == 2500,
      f"approved={cust3['approved_amount_inr']} payable={cust3['estimated_payable_inr']}")

print()
fails = [r for r in results if not r[1]]
print(f"== {len(results) - len(fails)}/{len(results)} checks passed ==")
