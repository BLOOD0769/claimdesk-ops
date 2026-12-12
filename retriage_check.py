"""Verify docs-complete re-triage (R3 resume)."""
import json
import urllib.error
import urllib.request

BASE = "http://localhost:8000"


def call(path, body=None, method="GET"):
    req = urllib.request.Request(
        BASE + path, method=method,
        data=json.dumps(body or {}).encode() if method != "GET" else None,
        headers={"Content-Type": "application/json",
                 "X-Ops-Key": "claims-ops-2026"})  # timeline/queue are ops-guarded
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


call("/api/admin/reset", {}, "POST")
claim = {
    "policy_no": "MP-1006", "claim_type": "accident",
    "incident_date": "2026-12-10", "garage_id": "G-01",
    "description": "Bumper crack.",
    "declarations": {"driver_had_valid_licence": True, "alcohol_involved": False,
                     "commercial_use": False, "cause": "collision"},
    "documents_submitted": ["RC", "DRIVING_LICENCE", "PHOTOS"],
    "estimate": [{"item": "Rear bumper", "part_type": "plastic", "amount_inr": 7000},
                 {"item": "Paint", "part_type": "paint", "amount_inr": 3000},
                 {"item": "Labour", "part_type": "labour", "amount_inr": 2000}]}
s, filed = call("/api/claims", claim, "POST")
print("at filing:", filed["status"], "| missing:", filed["missing_documents"])

s, r = call(f"/api/claims/{filed['claim_id']}/documents",
            {"documents": ["REPAIR_ESTIMATE"], "policy_no": "MP-1006"}, "POST")
print("after docs sent: ok =", r.get("ok"), "| still missing:", r.get("missing_documents"))

s, tl = call(f"/api/claims/{filed['claim_id']}/timeline")
for e in tl["events"]:
    print("  event:", e["action"], "--", e["detail"])

s, cust = call(f"/api/customer/claims/{filed['claim_id']}?policy_no=MP-1006")
print("customer sees status:", cust["status"])
print("customer timeline:", [e["what"] for e in cust["timeline"]])
