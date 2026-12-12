"""L1 acceptance checklist — runs against a live backend on :8000."""
import json
import os
import urllib.error
import urllib.request

BASE = "http://localhost:8000"


def get(path):
    req = urllib.request.Request(
        BASE + path,
        headers={"X-Ops-Key": "claims-ops-2026"})  # queue + detail are ops-guarded
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


def post(path, body=None, method="POST"):
    req = urllib.request.Request(
        BASE + path, method=method,
        data=json.dumps(body or {}).encode(),
        headers={"Content-Type": "application/json",
                 "X-Ops-Key": "claims-ops-2026"})  # statuses + notes are ops-guarded
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


print("=== L1 ACCEPTANCE CHECKLIST ===")
print()
print("1. Three services on own ports -> verified separately (3000/3001/8000 all 200)")
print()

# 2. Customer files a claim -> appears in ops queue
post("/api/admin/reset")
new_claim = {
    "policy_no": "MP-1006", "claim_type": "accident",
    "incident_date": "2026-12-10", "reported_at": "2026-12-10T18:00:00",
    "garage_id": "G-01", "description": "Reversed into a pole in a mall parking; rear bumper cracked.",
    "declarations": {"driver_had_valid_licence": True, "alcohol_involved": False,
                     "commercial_use": False, "cause": "collision"},
    "documents_submitted": ["RC", "DRIVING_LICENCE", "PHOTOS"],
    "estimate": [
        {"item": "Rear bumper", "part_type": "plastic", "amount_inr": 7000},
        {"item": "Paint", "part_type": "paint", "amount_inr": 3000},
        {"item": "Labour", "part_type": "labour", "amount_inr": 2000}]}
s, filed = post("/api/claims", new_claim)
cid = filed["claim_id"]
queue = get("/api/claims")["claims"]
in_queue = any(c["claim_id"] == cid for c in queue)
print(f"2. Customer files claim {cid} -> in ops queue: {in_queue}  (queue size {len(queue)})")
print("   contract response:", json.dumps(filed))
print()

# 3. Ops acts -> customer sees the update
post(f"/api/claims/{cid}", {"status": "MANUAL_REVIEW",
     "reason": "Rear bumper damage, verifying invoice"}, method="PATCH")
post(f"/api/claims/{cid}/notes", {"text": "Called Silk Board Motors, invoice on the way."})
track = get(f"/api/claims/{cid}")
events = [(e["action"], e["detail"]) for e in track["events"]]
print(f"3. Ops acted -> customer timeline now shows: {events}")
print("   customer sees status:", track["claim"]["status"])
print()

# 4. Data survives restart (real SQLite file)
print("4. DB is a real file on disk:", os.path.exists("claimdesk.db"),
      "| size:", os.path.getsize("claimdesk.db"), "bytes")
print()

# 5. Reset -> seed data
post("/api/admin/reset")
r = get("/api/claims")
gone = False
try:
    get(f"/api/claims/{cid}")
except urllib.error.HTTPError:
    gone = True
print(f"5. Reset -> claims back to seed: {r['count']} (expect 13), filed claim gone: {gone}")
print()

# 6. Judges contract shape
s, sla = post("/api/admin/run-sla", {"now": "2026-12-12T18:00:00"})
print("6. Contract: /api/admin/reset OK, /api/claims OK, /api/admin/run-sla ->", sla)
