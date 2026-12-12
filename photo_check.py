"""Photo feature checks: upload validation, scoped serving, persistence."""
import http.client
import json

HOST, PORT = "localhost", 8000
results = []


def check(name, ok, detail=""):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} - {name}" + (f" | {detail}" if detail else ""))


def req(method, path, body=None, headers=None, raw=False):
    conn = http.client.HTTPConnection(HOST, PORT, timeout=10)
    data = body if raw else (json.dumps(body).encode() if body is not None else None)
    h = dict(headers or {})
    if body is not None and not raw:
        h.setdefault("Content-Type", "application/json")
    conn.request(method, path, body=data, headers=h)
    r = conn.getresponse()
    payload = r.read()
    ct = r.getheader("Content-Type") or ""
    conn.close()
    parsed = {}
    if "json" in ct:
        try:
            parsed = json.loads(payload or b"{}")
        except Exception:
            parsed = {}
    return r.status, payload, ct, parsed


PNG = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + b"\x00" * 40
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 40
FAKE = b"#!/bin/sh\nrm -rf /"
GARBAGE = b"\x00\x01\x02\x03not-an-image"


def new_claim():
    req("POST", "/api/admin/reset", body={})
    s, _, _, c = req("POST", "/api/claims", body={
        "policy_no": "MP-1006", "claim_type": "accident",
        "incident_date": "2026-12-10", "garage_id": "G-01",
        "description": "Bumper broken.",
        "declarations": {"driver_had_valid_licence": True,
                         "alcohol_involved": False, "commercial_use": False,
                         "cause": "collision"},
        "documents_submitted": ["RC", "DRIVING_LICENCE", "PHOTOS", "REPAIR_ESTIMATE"],
        "estimate": [{"item": "Front bumper", "part_type": "plastic",
                      "amount_inr": 8000}],
    })
    return c["claim_id"]


# 1. real PNG upload accepted, magic-byte type recorded
cid = new_claim()
s, _, _, r = req("POST", f"/api/claims/{cid}/photo", body=PNG, raw=True,
                 headers={"Content-Type": "image/png", "X-Filename": "bumper.png"})
check("1 real PNG accepted", s == 200 and r["photo"]["content_type"] == "image/png", str(s))

# 2. photo meta reaches ops detail
s, _, _, d = req("GET", f"/api/claims/{cid}")
check("2 ops detail carries photo meta",
      d["photo"]["filename"] == "bumper.png" and d["photo"]["size_bytes"] == len(PNG),
      str(d.get("photo")))

# 3. serving it back byte-identical
s, body, ct, _ = req("GET", f"/api/claims/{cid}/photo")
check("3 photo served byte-identical with right type",
      s == 200 and body == PNG and ct == "image/png", ct)

# 4. customer view sees the flag
s, _, _, d = req("GET", f"/api/customer/claims/{cid}?policy_no=MP-1006")
check("4 customer view photo_attached", d.get("photo_attached") is True,
      str(d.get("photo_attached")))

# 5. re-upload replaces (one photo per claim)
s, _, _, _ = req("POST", f"/api/claims/{cid}/photo", body=JPEG, raw=True,
                 headers={"Content-Type": "image/jpeg", "X-Filename": "side.jpg"})
s, body, ct, _ = req("GET", f"/api/claims/{cid}/photo")
check("5 re-upload replaces the old photo", s == 200 and body == JPEG, str(len(body)))

# 6. fake image (script bytes, .jpg name) refused by magic bytes
s, _, _, _ = req("POST", f"/api/claims/{cid}/photo", body=FAKE, raw=True,
                 headers={"Content-Type": "image/jpeg",
                          "X-Filename": "totally-a-photo.jpg"})
check("6 renamed script refused (magic bytes)", s == 400, str(s))

# 7. random binary refused
s, _, _, _ = req("POST", f"/api/claims/{cid}/photo", body=GARBAGE, raw=True,
                 headers={"Content-Type": "image/png"})
check("7 garbage bytes refused", s == 400, str(s))

# 8. empty upload refused
s, _, _, _ = req("POST", f"/api/claims/{cid}/photo", body=b"", raw=True,
                 headers={"Content-Type": "image/png"})
check("8 empty upload refused", s == 400, str(s))

# 9. PHOTO_ADDED lands in the audit trail
s, _, _, d = req("GET", f"/api/claims/{cid}")
actions = [e["action"] for e in d["events"]]
check("9 PHOTO_ADDED in audit trail", "PHOTO_ADDED" in actions, str(actions))

# 10. garage scoping: right garage reads, wrong garage 404
req("POST", f"/api/claims/{cid}/garage-request", body={"garage_id": "G-01"})
s, body, _, _ = req("GET", f"/api/claims/{cid}/photo",
                    headers={"X-Garage-Id": "G-01"})
ok_g1 = s == 200 and body == JPEG
s, _, _, _ = req("GET", f"/api/claims/{cid}/photo",
                 headers={"X-Garage-Id": "G-10"})
check("10 garage scoping: G-01 reads, G-10 -> 404", ok_g1 and s == 404,
      f"g1={ok_g1} g10={s}")

# 11. photo meta on the garage job payload (what the portal renders)
s, _, _, r = req("GET", "/api/garage/jobs", headers={"X-Garage-Id": "G-01"})
job = next((j for j in r["jobs"] if j["claim_id"] == cid), None)
check("11 garage job carries photo meta",
      job is not None and job["photo"]["size_bytes"] == len(JPEG),
      str(job and job["photo"]))

# 12. claim without a photo: clean 404, no crash
cid2 = new_claim()  # fresh, no upload
s, _, _, _ = req("GET", f"/api/claims/{cid2}/photo")
check("12 no photo -> clean 404", s == 404, str(s))

# ---- 13-16: identity-document photos (driving_licence, rc) — officer
# only. A workshop asking for them gets the same 404 as a missing photo,
# so a probing garage can't even tell whether one exists.
cid3 = new_claim()
s, _, _, r = req("POST", f"/api/claims/{cid3}/photo?kind=driving_licence",
                 body=PNG, raw=True, headers={"Content-Type": "image/png"})
check("13 licence photo upload accepted", s == 200 and r["photo"]["kind"] == "driving_licence", str(s))
s, _, _, _ = req("POST", f"/api/claims/{cid3}/photo?kind=rc",
                 body=JPEG, raw=True, headers={"Content-Type": "image/jpeg"})
check("14 rc photo upload accepted", s == 200, str(s))
s, body, _, _ = req("GET", f"/api/claims/{cid3}/photo?kind=driving_licence")
ok_ops = s == 200 and body == PNG
s, _, _, _ = req("GET", f"/api/claims/{cid3}/photo?kind=driving_licence",
                 headers={"X-Garage-Id": "G-01"})
s2, _, _, _ = req("GET", f"/api/claims/{cid3}/photo?kind=rc",
                  headers={"X-Garage-Id": "G-01"})
check("15 licence/rc: officer reads, ASSIGNED garage 404s both",
      ok_ops and s == 404 and s2 == 404, f"ops={ok_ops} g1_dl={s} g1_rc={s2}")
s, _, _, d = req("GET", f"/api/claims/{cid3}")
check("16 ops detail carries doc_photos meta",
      d["doc_photos"]["driving_licence"]["filename"] is not None
      and d["doc_photos"]["rc"]["size_bytes"] == len(JPEG),
      str(d.get("doc_photos"))[:80])

print()
fails = [r for r in results if not r]
print(f"== {len(results) - len(fails)}/{len(results)} checks passed ==")
