"""Privacy & integrity tests for the customer boundary."""
import json
import urllib.error
import urllib.request

BASE = "http://localhost:8000"
PASS = 0
FAIL = 0


def call(path, body=None, method="GET"):
    req = urllib.request.Request(
        BASE + path,
        method=method,
        data=json.dumps(body or {}).encode() if method != "GET" else None,
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def check(name, ok, detail=""):
    global PASS, FAIL
    if ok:
        PASS += 1
        print(f"  PASS  {name}")
    else:
        FAIL += 1
        print(f"  FAIL  {name}  {detail}")


print("== setup: reset, file a claim, act as ops ==")
call("/api/admin/reset", {}, "POST")
new_claim = {
    "policy_no": "MP-1006", "claim_type": "accident",
    "incident_date": "2026-12-10",
    "garage_id": "G-01",
    "description": "Reversed into a pole; rear bumper cracked.",
    "declarations": {"driver_had_valid_licence": True, "alcohol_involved": False,
                     "commercial_use": False, "cause": "collision"},
    "documents_submitted": ["RC", "DRIVING_LICENCE", "PHOTOS"],
    "estimate": [{"item": "Rear bumper", "part_type": "plastic", "amount_inr": 7000},
                 {"item": "Paint", "part_type": "paint", "amount_inr": 3000},
                 {"item": "Labour", "part_type": "labour", "amount_inr": 2000}]}
s, filed = call("/api/claims", new_claim, "POST")
cid = filed["claim_id"]
check("claim filed via contract (no reported_at sent)", s == 201, filed)
check("contract now returns engine payout (PC-1 shape -> 6750)",
      filed["estimated_payable_inr"] == 6750, filed.get("estimated_payable_inr"))
call(f"/api/claims/{cid}", {"status": "MANUAL_REVIEW",
     "reason": "SECRET-REASON verifying invoice"}, "PATCH")
call(f"/api/claims/{cid}/notes", {"text": "SECRET-NOTE invoice follows tomorrow."}, "POST")

print()
print("== 1. customer endpoint privacy ==")
s, cust = call(f"/api/customer/claims/{cid}")
body = json.dumps(cust)
check("customer endpoint exists", s == 200, s)
check("no internal note text", "SECRET-NOTE" not in body)
# Product decision (12:45): the officer's reason is now CUSTOMER-FACING.
# It must appear in officer_reason, and the ops note must still never leak.
check("officer reason is customer-facing", cust.get("officer_reason") == "SECRET-REASON verifying invoice",
      cust.get("officer_reason"))
check("no note text in officer_reason", "SECRET-NOTE" not in (cust.get("officer_reason") or ""))
check("no NCB percent", "ncb_percent" not in body)
check("no OD premium", "base_od_premium" not in body and "premium" not in body)
check("no IDV", "idv_inr" not in body and "IDV" not in body)
check("no policy dates (internal)", "start_date" not in body and "end_date" not in body)
check("no reminders bookkeeping", "reminders_sent" not in body)
check("has status", cust.get("status") == "MANUAL_REVIEW")
check("has vehicle", cust["policy"]["make_model"] == "Maruti Baleno")
check("has required docs", "REPAIR_ESTIMATE" in cust["required_documents"])
check("has missing docs", cust["missing_documents"] == ["REPAIR_ESTIMATE"])
tl = cust["timeline"]
check("timeline has filed event", any("filed" in e["what"].lower() for e in tl))
check("timeline has status move (public wording)",
      any("MANUAL_REVIEW" in e["what"] for e in tl))
check("timeline note is safe wording",
      any(e["what"] == "Update from the claims team" for e in tl))
check("timeline never leaks note content",
      all("SECRET-NOTE" not in e["what"] for e in tl))

print()
print("== 2. ops endpoint still has internals (unchanged behavior) ==")
s, ops = call(f"/api/claims/{cid}")
check("ops sees note text", "SECRET-NOTE" in json.dumps(ops))
check("ops sees reason", "SECRET-REASON" in json.dumps(ops))
check("ops sees premium/NCB", "ncb_percent" in json.dumps(ops))

print()
print("== 3. reported_at integrity ==")
s, _ = call("/api/admin/reset", {}, "POST")
backdated = dict(new_claim, reported_at="2026-11-01T09:00:00")
s1, r1 = call("/api/claims", backdated, "POST")
check("contract honours a VALID past reported_at (judges' fixture style)",
      s1 == 201 and r1["claim_id"] == "CL-0117", (s1, r1))
future = dict(new_claim, reported_at="2027-01-01T09:00:00")
s2, r2 = call("/api/claims", future, "POST")
check("future reported_at rejected 400", s2 == 400, (s2, r2))
garbage = dict(new_claim, reported_at="not-a-date")
s3, r3 = call("/api/claims", garbage, "POST")
check("garbage reported_at rejected 400", s3 == 400, (s3, r3))
nostamp = {k: v for k, v in new_claim.items() if k != "reported_at"}
s4, r4 = call("/api/claims", nostamp, "POST")
s, fresh = call(f"/api/claims/{r4['claim_id']}")
stamped_now = fresh["claim"]["reported_at"].startswith("2026-12-12T")
check("missing reported_at -> server stamps it", s4 == 201 and stamped_now,
      fresh["claim"]["reported_at"])

print()
print(f"RESULT: {PASS} passed, {FAIL} failed")
