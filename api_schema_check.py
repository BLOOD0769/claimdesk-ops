"""Live responses must match the documented OpenAPI models.

The portals' TypeScript types are generated from OpenAPI (web/openapi.json).
Those models are documentation-only on the server (no response_model
filtering), so this check is what keeps docs, types and server honest:
every screen-facing endpoint is called against a live backend on :8000 and
its JSON is validated against its model with extra fields FORBIDDEN.

    python api_schema_check.py
"""
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "backend"))
import schemas  # noqa: E402

BASE = "http://localhost:8000"
results = []


def call(path, body=None, method="GET", headers=None, raw=None):
    h = {"Content-Type": "application/json", **(headers or {})}
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(BASE + path, method=method, data=data, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def check(name, model, status, payload, want=200):
    try:
        assert status == want, f"HTTP {status}: {payload}"
        model.model_validate(payload)
        results.append(True)
        print("PASS -", name)
    except Exception as e:  # noqa: BLE001
        results.append(False)
        print("FAIL -", name, "|", str(e)[:400])


call("/api/admin/reset", {}, "POST")
check("health", schemas.Health, *call("/api/health"))
check("meta", schemas.Meta, *call("/api/meta"))
check("policy lookup", schemas.PolicyLookup,
      *call("/api/policies?policy_no=MP-1006&reg_no=KA-03-LM-4321"))
check("garages", schemas.GarageList, *call("/api/garages"))

s, queue = call("/api/claims?sort=waiting")
check("queue (all seeded claims)", schemas.ClaimQueue, s, queue)
for c in queue["claims"]:
    check(f"detail {c['claim_id']}", schemas.ClaimDetail, *call(f"/api/claims/{c['claim_id']}"))
    check(f"customer view {c['claim_id']}", schemas.CustomerClaim,
          *call(f"/api/customer/claims/{c['claim_id']}?policy_no={c['policy_no']}"))
    check(f"copilot brief {c['claim_id']}", schemas.CopilotBriefResult,
          *call(f"/api/agent/copilot/{c['claim_id']}/brief"))
check("ops timeline", schemas.OpsTimeline, *call("/api/claims/CL-0101/timeline"))

# NCB advisory decision (R6).
s, ccp = call("/api/claims", {
    "policy_no": "MP-1006", "claim_type": "accident", "incident_date": "2026-12-11",
    "garage_id": "G-01", "declarations": {"driver_had_valid_licence": True,
    "alcohol_involved": False, "commercial_use": False, "cause": "collision"},
    "documents_submitted": ["RC", "DRIVING_LICENCE", "REPAIR_ESTIMATE", "PHOTOS"],
    "estimate": [{"item": "Bumper", "part_type": "plastic", "amount_inr": 8000}]}, "POST")
check("confirmation", schemas.ConfirmationResult,
      *call(f"/api/customer/claims/{ccp['claim_id']}/confirmation",
            {"policy_no": "MP-1006", "decision": "withdraw"}, "POST"))

# File an unpriced claim (the wizard's shape) and walk it through the flow.
s, filed = call("/api/claims", {
    "policy_no": "MP-1006", "reg_no": "KA-03-LM-4321", "claim_type": "accident",
    "incident_date": "2026-12-11", "garage_id": "G-01",
    "description": "Rear bumper cracked reversing in a mall basement.",
    "declarations": {"driver_had_valid_licence": True, "alcohol_involved": False,
                     "commercial_use": False, "cause": "collision"},
    "documents_submitted": ["RC", "DRIVING_LICENCE", "PHOTOS"], "estimate": []}, "POST")
check("file claim (contract)", schemas.FiledClaim, s, filed, 201)
cid = filed["claim_id"]
check("add documents", schemas.DocumentsResult,
      *call(f"/api/claims/{cid}/documents",
            {"documents": ["REPAIR_ESTIMATE"], "policy_no": "MP-1006"}, "POST"))
png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
check("photo upload", schemas.PhotoUploadResult,
      *call(f"/api/claims/{cid}/photo?kind=damage", method="POST", raw=png,
            headers={"Content-Type": "image/png"}))
check("note", schemas.ClaimDetail,
      *call(f"/api/claims/{cid}/notes", {"text": "Checked RC.", "author": "Ops team"}, "POST"))
check("garage request", schemas.ClaimDetail,
      *call(f"/api/claims/{cid}/garage-request", {"garage_id": "G-01", "note": "Rear only"}, "POST"))
check("garage jobs", schemas.GarageJobs, *call("/api/garage/jobs", headers={"X-Garage-Id": "G-01"}))
check("garage estimate", schemas.GarageEstimateResult,
      *call(f"/api/garage/jobs/{cid}/estimate",
            {"lines": [{"item": "Rear bumper", "part_type": "plastic", "amount_inr": 7200},
                       {"item": "Labour", "part_type": "labour", "amount_inr": 1800}]},
            "POST", headers={"X-Garage-Id": "G-01"}))
check("status change", schemas.ClaimDetail,
      *call(f"/api/claims/{cid}", {"status": "APPROVED", "reason": "Verified."}, "PATCH"))

# Filing assistant: deterministic paths (work without an LLM key).
check("filing set", schemas.FilingTurn,
      *call("/api/agent/filing/set", {"draft": {"policy_no": "MP-1006"},
                                      "patch": {"claim_type": "accident"}}, "POST"))

print(f"\n== {sum(results)}/{len(results)} schema checks passed ==")
sys.exit(0 if all(results) else 1)
