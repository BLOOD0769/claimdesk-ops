"""Privacy & integrity tests for the customer boundary."""
import json
import urllib.error
import urllib.request

BASE = "http://localhost:8000"
PASS = 0
FAIL = 0


def call(path, body=None, method="GET"):
    # Ops-key on every call: this suite exercises both the contract
    # (keyless) and the ops area (guarded). The key is harmless on the
    # contract endpoints and required on statuses/notes/queue.
    req = urllib.request.Request(
        BASE + path,
        method=method,
        data=json.dumps(body or {}).encode() if method != "GET" else None,
        headers={"Content-Type": "application/json",
                 "X-Ops-Key": "claims-ops-2026"})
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
print("== 1. customer endpoint privacy (two-factor: claim ID + policy no) ==")
s, cust = call(f"/api/customer/claims/{cid}?policy_no=MP-1006")
body = json.dumps(cust)
check("customer endpoint exists (with policy_no)", s == 200, s)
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
print("== 4. two-factor tracking + reg_no at filing ==")
s, _ = call("/api/admin/reset", {}, "POST")
s, r = call("/api/claims", new_claim, "POST")
cid2 = r["claim_id"]
s_none, _ = call(f"/api/customer/claims/{cid2}")
check("tracking without policy_no -> 400", s_none == 400, s_none)
s_a, e_a = call(f"/api/customer/claims/{cid2}?policy_no=MP-1001")
s_b, e_b = call("/api/customer/claims/CL-9999?policy_no=MP-1001")
check("tracking with WRONG policy_no -> 404", s_a == 404, s_a)
check("unknown claim gives the SAME 404 (uniform wording)",
      s_b == 404 and e_a["error"]["message"] == e_b["error"]["message"], (e_a, e_b))
s_ok, _ = call(f"/api/customer/claims/{cid2}?policy_no=MP-1006")
check("right claim ID + policy pair -> 200", s_ok == 200, s_ok)
s_w, _ = call(f"/api/claims/{cid2}/documents", {"documents": ["FIR"]}, "POST")
check("doc upload without policy_no -> 400", s_w == 400, s_w)
s_w2, _ = call(f"/api/claims/{cid2}/documents",
               {"documents": ["FIR"], "policy_no": "MP-1001"}, "POST")
check("doc upload with wrong policy_no -> 404", s_w2 == 404, s_w2)
s_w3, _ = call(f"/api/claims/{cid2}/documents",
               {"documents": ["FIR"], "policy_no": "MP-1006"}, "POST")
check("doc upload with right pair -> ok", s_w3 == 200, s_w3)
# Filing: reg_no is optional (contract fixtures don't carry one) but
# verified when present -- same answer as an unknown policy on mismatch.
s_f1, _ = call("/api/claims", dict(new_claim, reg_no="KA-03-LM-4321"), "POST")
check("filing with MATCHING reg_no -> 201", s_f1 == 201, s_f1)
s_f2, _ = call("/api/claims", dict(new_claim, reg_no="KA-99-ZZ-0000"), "POST")
check("filing with WRONG reg_no -> 404 (same as unknown policy)", s_f2 == 404, s_f2)
s_f3, _ = call("/api/claims", new_claim, "POST")
check("filing with bare policy_no (fixture shape) still works", s_f3 == 201, s_f3)

print()
print(f"RESULT: {PASS} passed, {FAIL} failed")
