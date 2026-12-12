"""ClaimDesk backend API -- the single brain both apps talk to.

Run directly (python backend/server.py) or via run.py. Port 8000.
The three contract endpoints (POST /api/admin/reset, POST /api/claims,
POST /api/admin/run-sla) are what the judges' check_practice.py calls.
"""
import json
import os
from datetime import datetime

from flask import Flask, jsonify, request

import clock
import db
import rules
from clock import now_str, today_str  # one place that knows about time
from engine import sla as engine_sla
from engine.flags import compute_flags
from engine.payout import compute_payout
from engine.triage import FAST_TRACK_LIMIT_INR
from engine.triage import triage

app = Flask(__name__)

# ---------------------------------------------------------------- helpers


def err(message, status=400, code="bad_request"):
    return jsonify({"error": {"code": code, "message": message}}), status


# Ops endpoints sit behind a shared passcode: the ops app is a
# single-team tool, and its actions (statuses, notes) must not be
# callable by whoever can reach the API. The key comes from the
# environment; the default exists so a fresh clone runs with zero
# configuration, and it is documented as a demo passcode in the README.
OPS_KEY = os.environ.get("CLAIMDESK_OPS_KEY", "claims-ops-2026")


def ops_guard():
    """Return an error response if the caller didn't present the ops
    key, else None (Flask before-return pattern)."""
    if request.headers.get("X-Ops-Key", "") != OPS_KEY:
        return err("Ops area — this action needs the team passcode.",
                   401, "unauthorized")
    return None


def parse_date(value, field):
    try:
        return datetime.strptime(value, "%Y-%m-%d").date()
    except (TypeError, ValueError):
        raise ValueError(f"{field} must be a date like 2026-12-12")


def claim_row_to_dict(row):
    return {
        "claim_id": row["claim_id"],
        "policy_no": row["policy_no"],
        "claim_type": row["claim_type"],
        "incident_date": row["incident_date"],
        "reported_at": row["reported_at"],
        "garage_id": row["garage_id"],
        "description": row["description"],
        "declarations": json.loads(row["declarations"]),
        "documents_submitted": json.loads(row["documents_submitted"]),
        "estimate": json.loads(row["estimate"]),
        "status": row["status"],
        "status_updated_at": row["status_updated_at"],
        "reminders_sent": row["reminders_sent"],
        "last_reminder_at": row["last_reminder_at"],
        "approved_amount_inr": row["approved_amount_inr"],
        "estimated_payable_inr": row["estimated_payable_inr"],
        "officer_reason": row["officer_reason"],
        "flags": json.loads(row["flags"] or "[]"),
    }


def estimate_total(estimate):
    return sum(int(line.get("amount_inr", 0)) for line in estimate)


def add_event(conn, claim_id, actor, action, detail="", detail_public=""):
    """One event, two wordings: `detail` for the ops audit trail,
    `detail_public` for the customer timeline (empty = customer never
    sees it). Fail-closed: forgetting the public wording hides the
    event from customers rather than leaking internals."""
    conn.execute(
        "INSERT INTO claim_events (claim_id, at, actor, action, detail, detail_public) VALUES (?,?,?,?,?,?)",
        (claim_id, now_str(), actor, action, detail, detail_public),
    )


def add_notification(conn, claim_id, template, to_role="customer", payload=""):
    conn.execute(
        "INSERT INTO notifications (claim_id, at, to_role, template, payload) VALUES (?,?,?,?,?)",
        (claim_id, now_str(), to_role, template, json.dumps(payload)),
    )


# Level 2: only the ACK is automatic for MANUAL_REVIEW-style outcomes.
# The playbook's templates (DOCS_MISSING, APPROVED, NCB_ADVISORY) are
# added by the engine; rejections get NOTHING automatic.
CONTRACT_TEMPLATES = {
    "DOCS_PENDING": "DOCS_MISSING",
    "FAST_TRACK_APPROVED": "APPROVED",
    "CUSTOMER_CONFIRMATION_PENDING": "NCB_ADVISORY",
}

# What the customer's timeline says about an automated decision. The
# rule text itself (R1-R8 + reason) stays ops-only in the audit trail.
PUBLIC_ENGINE_WORDING = {
    "FAST_TRACK_APPROVED": "Good news — your claim is approved.",
    "DOCS_PENDING": "We need your documents before we can review the claim.",
    "MANUAL_REVIEW": "A claims officer is reviewing your claim.",
    "SENIOR_REVIEW": "A senior claims officer is reviewing your claim.",
    "CUSTOMER_CONFIRMATION_PENDING":
        "We need your decision: the payout is smaller than the no-claim "
        "bonus you'd lose by claiming.",
    # REJECT_RECOMMENDED: intentionally no public wording. Rejections are
    # only ever RECOMMENDED — until a human confirms, the customer sees
    # nothing about a rejection.
}


def contract_response(conn, claim):
    missing = rules.missing_documents(
        claim["claim_type"], json.loads(claim["documents_submitted"]))
    notifs = [r["template"] for r in conn.execute(
        "SELECT template FROM notifications WHERE claim_id = ? ORDER BY id",
        (claim["claim_id"],))]
    return {
        "claim_id": claim["claim_id"],
        "status": claim["status"],
        "flags": json.loads(claim["flags"] or "[]"),
        "estimated_payable_inr": claim["estimated_payable_inr"] or 0,
        "missing_documents": missing,
        "notifications": notifs,
    }


def prior_approved_count(conn, policy_no, claim_id, start_date, end_date):
    """Approved claims (M-5 definition) on this policy within its year."""
    placeholders = ", ".join("?" for _ in rules.APPROVED_LIKE)
    return conn.execute(
        f"""SELECT COUNT(*) FROM claims
            WHERE policy_no = ? AND claim_id != ?
              AND status IN ({placeholders})
              AND incident_date BETWEEN ? AND ?""",
        (policy_no, claim_id, *rules.APPROVED_LIKE, start_date, end_date)
    ).fetchone()[0]


def duplicate_count(conn, policy_no, claim_id, incident_date):
    """B2 DUPLICATE_SUSPECTED input: other claims on this policy —
    ignoring REJECTED, AUTO_CLOSED and WITHDRAWN ones (a withdrawn claim
    wasn't paid; filing again is the customer changing their mind, not a
    duplicate) — whose incident date falls within 3 days (inclusive)."""
    return conn.execute(
        """SELECT COUNT(*) FROM claims
           WHERE policy_no = ? AND claim_id != ?
             AND status NOT IN ('REJECTED', 'AUTO_CLOSED', 'WITHDRAWN')
             AND abs(julianday(incident_date) - julianday(?)) <= 3.0""",
        (policy_no, claim_id, incident_date)).fetchone()[0]


def process_new_claim(conn, claim, policy, garage_network):
    """The B1 -> B4 pipeline for a freshly filed claim: payout, flags,
    triage (status), notifications and the engine audit event. Zero LLM.

    Order matters: B1 documents -> Part A payout -> B2 flags -> B3
    triage -> B4 notifications. Missing documents are computed for every
    claim regardless of the triage outcome (B1 runs first in the
    playbook)."""
    prior = prior_approved_count(conn, claim["policy_no"], claim["claim_id"],
                                 policy["start_date"], policy["end_date"])
    breakdown = compute_payout(
        dict(policy), claim["claim_type"], claim["incident_date"],
        json.loads(claim["estimate"]), prior)
    payable = breakdown["estimated_payable_inr"]

    flags = compute_flags(
        dict(policy), claim["claim_type"], claim["incident_date"],
        claim["reported_at"], breakdown["gross_estimate_inr"], payable,
        prior, duplicate_count(conn, claim["policy_no"], claim["claim_id"],
                               claim["incident_date"]))

    missing = rules.missing_documents(
        claim["claim_type"], json.loads(claim["documents_submitted"]))
    status, extra_flags, reason = triage(
        dict(policy), claim["incident_date"], json.loads(claim["declarations"]),
        claim["claim_type"], missing, flags, payable, garage_network)
    all_flags = flags + [f for f in extra_flags if f not in flags]

    # R1/R2 outcomes pay nothing (payout 0), even though the Part A math
    # was still needed to get here. The breakdown is kept for the ops
    # drawer — it shows what WOULD have been payable.
    if status == "REJECT_RECOMMENDED":
        payable = 0

    conn.execute(
        """UPDATE claims SET status = ?, status_updated_at = ?,
                  estimated_payable_inr = ?, payout_breakdown = ?, flags = ?
           WHERE claim_id = ?""",
        (status, now_str(), payable, json.dumps(breakdown),
         json.dumps(all_flags), claim["claim_id"]))

    # B4: ACK was stored at insert; the status template follows. A
    # REJECT_RECOMMENDED claim gets NO automatic notification.
    template = CONTRACT_TEMPLATES.get(status)
    if template:
        add_notification(conn, claim["claim_id"], template)

    # The decision itself, dual-worded: ops sees the rule + reason, the
    # customer sees a plain sentence (nothing at all for rejections).
    add_event(conn, claim["claim_id"], "engine", "TRIAGED", reason,
              PUBLIC_ENGINE_WORDING.get(status, ""))

    # Split-loss watch (fraud vector): one repair broken into several
    # small claims can ride under the fast-track limit. The playbook's
    # R7 is payout-based, so the status stays per spec — but ops gets an
    # audit-line with the combined exposure before they bless it.
    if payable <= 25_000:
        siblings = conn.execute(
            """SELECT claim_id, estimated_payable_inr FROM claims
               WHERE policy_no = ? AND claim_id != ?
                 AND status NOT IN ('REJECTED', 'AUTO_CLOSED', 'WITHDRAWN')
                 AND abs(julianday(incident_date) - julianday(?)) <= 30.0""",
            (claim["policy_no"], claim["claim_id"], claim["incident_date"])).fetchall()
        combined = payable + sum(s["estimated_payable_inr"] or 0 for s in siblings)
        if combined > 25_000:
            ids = ", ".join(s["claim_id"] for s in siblings)
            add_event(conn, claim["claim_id"], "engine", "REVIEW_FLAG",
                      f"Possible split loss: this payout (Rs {payable:,}) plus recent "
                      f"claims on this policy ({ids or 'none'}) totals Rs {combined:,} "
                      f"— above the Rs 25,000 fast-track limit. Verify the repairs "
                      f"aren't one loss split into parts.", "")
    return status, all_flags, payable


# ---------------------------------------------------------------- CORS

@app.after_request
def add_cors(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    # X-Ops-Key must be preflight-approved or every guarded call from the
    # ops app dies in the browser before it reaches Flask.
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type, X-Ops-Key"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, OPTIONS"
    return resp


# ---------------------------------------------------------------- meta


@app.get("/api/health")
def health():
    with db.connect() as conn:
        count = conn.execute("SELECT COUNT(*) FROM claims").fetchone()[0]
    return jsonify({"ok": True, "claims": count, "today": today_str()})


@app.get("/api/meta")
def meta():
    return jsonify({
        "statuses": rules.STATUSES,
        "claim_types": rules.CLAIM_TYPES,
        "part_types": rules.PART_TYPES,
        "causes": rules.CAUSES,
        "doc_codes": rules.DOC_CODES,
        "required_documents": rules.REQUIRED_DOCS,
    })


# ---------------------------------------------------------------- reference data


@app.get("/api/policies")
def lookup_policy():
    policy_no = (request.args.get("policy_no") or "").strip().upper()
    reg_no = (request.args.get("reg_no") or "").strip().upper()
    if not policy_no or not reg_no:
        return err("Give both policy_no and reg_no.")
    with db.connect() as conn:
        row = conn.execute(
            "SELECT * FROM policies WHERE UPPER(policy_no) = ?", (policy_no,)
        ).fetchone()
        if row is None or row["reg_no"].upper() != reg_no:
            return err(
                "We couldn't match that policy number and registration. "
                "Check them against your policy document.", 404, "not_found")
        p = dict(row)
        p["zero_dep_addon"] = bool(p["zero_dep_addon"])
        return jsonify({"policy": p})


@app.get("/api/garages")
def garages():
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM garages ORDER BY city, name").fetchall()
    out = [dict(r) | {"network": bool(r["network"])} for r in rows]
    return jsonify({"garages": out})


# ---------------------------------------------------------------- contract endpoints


@app.post("/api/admin/reset")
def reset():
    db.init_db(force=True)
    return jsonify({"ok": True})


@app.post("/api/claims")
def file_claim():
    body = request.get_json(silent=True) or {}

    def need(field, label):
        if not body.get(field):
            raise ValueError(f"{label} is required.")

    try:
        need("policy_no", "Policy number")
        need("claim_type", "Claim type")
        need("incident_date", "Incident date")
        need("garage_id", "Garage")
        incident = parse_date(body.get("incident_date"), "Incident date")
        # Anchored to the dataset's day (clock.py), not the laptop clock:
        # fixtures behave identically on any machine.
        if incident > clock.today():
            raise ValueError("Incident date can't be in the future.")
        if body["claim_type"] not in rules.CLAIM_TYPES:
            raise ValueError("Claim type must be one of: " + ", ".join(rules.CLAIM_TYPES))
        declarations = body.get("declarations") or {}
        for key in ("driver_had_valid_licence", "alcohol_involved", "commercial_use"):
            if not isinstance(declarations.get(key), bool):
                raise ValueError(f"declarations.{key} must be true or false.")
        if declarations.get("cause") not in rules.CAUSES:
            raise ValueError("declarations.cause is not a valid cause.")
        docs = body.get("documents_submitted") or []
        if not isinstance(docs, list) or any(d not in rules.DOC_CODES for d in docs):
            raise ValueError("documents_submitted contains an unknown document code.")
        estimate = body.get("estimate") or []
        if not isinstance(estimate, list):
            raise ValueError("estimate must be a list of lines.")
        for line in estimate:
            if not line.get("item") or line.get("part_type") not in rules.PART_TYPES:
                raise ValueError("Each estimate line needs an item and a valid part_type.")
            if not isinstance(line.get("amount_inr"), (int, float)) or line["amount_inr"] < 0:
                raise ValueError("Each estimate line needs a positive amount_inr.")
        # reported_at: the contract honours a caller-supplied value (the
        # judges' fixture claims carry one), but it must be sane. Our own
        # customer app sends nothing -- the server stamps it, so a report
        # can't be backdated from the outside. The future check anchors to
        # the dataset's day, like every other validation.
        reported_at = body.get("reported_at") or now_str()
        try:
            reported = datetime.strptime(reported_at, "%Y-%m-%dT%H:%M:%S")
        except (TypeError, ValueError):
            raise ValueError("reported_at must look like 2026-12-12T18:00:00.")
        if reported.date() > clock.today():
            raise ValueError("reported_at can't be in the future.")
    except ValueError as e:
        return err(str(e))

    with db.connect() as conn:
        policy = conn.execute(
            "SELECT * FROM policies WHERE UPPER(policy_no) = ?",
            (body["policy_no"].strip().upper(),)).fetchone()
        if policy is None:
            return err("Unknown policy number.", 404, "not_found")
        # Registration check: the contract fixtures don't carry reg_no, so
        # it's optional -- but when a caller sends one it must match the
        # policy. Mismatch answers exactly like an unknown policy: never
        # reveal that a policy number exists on its own.
        reg_no = (body.get("reg_no") or "").strip().upper()
        if reg_no and reg_no != policy["reg_no"].strip().upper():
            return err("We couldn't find a policy matching those details.", 404, "not_found")
        garage = conn.execute(
            "SELECT * FROM garages WHERE garage_id = ?", (body["garage_id"],)).fetchone()
        if garage is None:
            return err("Unknown garage.", 404, "not_found")

        claim_id = (body.get("claim_id") or "").strip() or db.next_claim_id(conn)
        exists = conn.execute("SELECT 1 FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if exists:
            return err(f"Claim {claim_id} already exists.", 409, "conflict")

        conn.execute(
            """INSERT INTO claims (
                   claim_id, policy_no, claim_type, incident_date, reported_at,
                   garage_id, description, declarations, documents_submitted,
                   estimate, status, status_updated_at, reminders_sent,
                   last_reminder_at, approved_amount_inr, created_at,
                   estimated_payable_inr, payout_breakdown, officer_reason
               ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                claim_id, policy["policy_no"], body["claim_type"],
                body["incident_date"], reported_at, body["garage_id"],
                body.get("description", ""),
                json.dumps(declarations),
                json.dumps(docs),
                json.dumps(estimate),
                "SUBMITTED", now_str(),
                0, None, None, now_str(),
                None, None, None,
            ),
        )
        add_event(conn, claim_id, "customer", "FILED", "Claim filed", "Claim filed")
        add_notification(conn, claim_id, "ACK")

        claim = conn.execute("SELECT * FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        process_new_claim(conn, claim, policy, bool(garage["network"]))
        claim = conn.execute("SELECT * FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        return jsonify(contract_response(conn, claim)), 201


@app.post("/api/admin/run-sla")
def run_sla_endpoint():
    """B5 on demand: apply S1-S3 as of the given `now`. Deterministic —
    the same now always produces the same actions."""
    body = request.get_json(silent=True) or {}
    now = body.get("now") or now_str()
    try:
        datetime.strptime(now, "%Y-%m-%dT%H:%M:%S")
    except (TypeError, ValueError):
        return err("now must look like 2026-12-12T18:00:00.")
    with db.connect() as conn:
        actions = engine_sla.run_sla(conn, now)
    return jsonify({"actions": actions})


# ---------------------------------------------------------------- queue + detail


SORTS = {
    "newest": "c.reported_at DESC, c.claim_id DESC",
    "oldest": "c.reported_at ASC, c.claim_id ASC",
    "waiting": "c.status_updated_at ASC, c.claim_id ASC",   # longest waiting first
    "updated": "c.status_updated_at DESC, c.claim_id DESC",
}


@app.get("/api/claims")
def list_claims():
    blocked = ops_guard()
    if blocked:
        return blocked
    status = (request.args.get("status") or "").strip()
    claim_type = (request.args.get("type") or "").strip()
    q = (request.args.get("q") or "").strip()
    sort = SORTS.get(request.args.get("sort") or "newest", SORTS["newest"])

    sql = """SELECT c.*, p.holder_first_name, p.make_model, p.reg_no, p.city AS policy_city,
                    g.name AS garage_name, g.network AS garage_network
             FROM claims c
             JOIN policies p ON p.policy_no = c.policy_no
             JOIN garages g ON g.garage_id = c.garage_id"""
    clauses, params = [], []
    if status:
        clauses.append("c.status = ?")
        params.append(status)
    if claim_type:
        clauses.append("c.claim_type = ?")
        params.append(claim_type)
    if q:
        like = f"%{q.upper()}%"
        clauses.append("(UPPER(c.claim_id) LIKE ? OR UPPER(c.policy_no) LIKE ? OR "
                       "UPPER(p.holder_first_name) LIKE ? OR UPPER(p.reg_no) LIKE ?)")
        params += [like, like, like, like]
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += f" ORDER BY {sort}"

    with db.connect() as conn:
        rows = conn.execute(sql, params).fetchall()
        out = []
        for r in rows:
            d = claim_row_to_dict(r) | {
                "holder_first_name": r["holder_first_name"],
                "make_model": r["make_model"],
                "reg_no": r["reg_no"],
                "garage_name": r["garage_name"],
                "garage_network": bool(r["garage_network"]),
                "estimate_total_inr": estimate_total(json.loads(r["estimate"])),
                "missing_documents": rules.missing_documents(
                    r["claim_type"], json.loads(r["documents_submitted"])),
            }
            out.append(d)
    return jsonify({"claims": out, "count": len(out)})


@app.get("/api/claims/<claim_id>")
def claim_detail(claim_id):
    blocked = ops_guard()
    if blocked:
        return blocked
    with db.connect() as conn:
        row = conn.execute(
            """SELECT c.*, p.holder_first_name, p.city AS policy_city, p.make_model,
                      p.reg_no, p.first_registration_date, p.idv_inr, p.start_date,
                      p.end_date, p.zero_dep_addon, p.ncb_percent, p.base_od_premium_inr,
                      g.name AS garage_name, g.city AS garage_city, g.network AS garage_network
               FROM claims c
               JOIN policies p ON p.policy_no = c.policy_no
               JOIN garages g ON g.garage_id = c.garage_id
               WHERE c.claim_id = ?""", (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        events = [dict(e) for e in conn.execute(
            "SELECT at, actor, action, detail FROM claim_events WHERE claim_id = ? ORDER BY id",
            (claim_id,))]
        note_rows = [dict(n) for n in conn.execute(
            "SELECT at, author, text FROM notes WHERE claim_id = ? ORDER BY id", (claim_id,))]
        submitted = json.loads(row["documents_submitted"])
        estimate = json.loads(row["estimate"])
        policy = {
            "policy_no": row["policy_no"], "holder_first_name": row["holder_first_name"],
            "city": row["policy_city"], "make_model": row["make_model"],
            "reg_no": row["reg_no"], "first_registration_date": row["first_registration_date"],
            "idv_inr": row["idv_inr"], "start_date": row["start_date"],
            "end_date": row["end_date"], "zero_dep_addon": bool(row["zero_dep_addon"]),
            "ncb_percent": row["ncb_percent"], "base_od_premium_inr": row["base_od_premium_inr"],
        }
        garage = {"garage_id": row["garage_id"], "name": row["garage_name"],
                  "city": row["garage_city"], "network": bool(row["garage_network"])}
        claim = claim_row_to_dict(row)
        return jsonify({
            "claim": claim,
            "policy": policy,
            "garage": garage,
            "required_documents": rules.REQUIRED_DOCS.get(claim["claim_type"], []),
            "missing_documents": rules.missing_documents(claim["claim_type"], submitted),
            "estimate_total_inr": estimate_total(estimate),
            "estimated_payable_inr": row["estimated_payable_inr"],
            "payout_breakdown": (json.loads(row["payout_breakdown"])
                                 if row["payout_breakdown"] else None),
            "officer_reason": row["officer_reason"],
            "events": events,
            "notes": note_rows,
        })


@app.get("/api/claims/<claim_id>/timeline")
def claim_timeline(claim_id):
    blocked = ops_guard()
    if blocked:
        return blocked
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        events = [dict(e) for e in conn.execute(
            "SELECT at, actor, action, detail FROM claim_events WHERE claim_id = ? ORDER BY id",
            (claim_id,))]
    return jsonify({"claim_id": claim_id, "status": row["status"], "events": events})


# ---------------------------------------------------------------- customer view

ACTOR_PUBLIC = {
    "customer": "you",
    "ops": "the claims team",
    "engine": "the claims team",
    "sla": "the claims team",
    "agent": "the claims team",
}


def customer_timeline(conn, claim_id):
    """Customer-safe timeline: only events that carry public wording.
    Internal notes, ops reasons and SLA internals are invisible here by
    construction -- the customer app's only read endpoint is this one."""
    rows = conn.execute(
        "SELECT at, actor, detail_public FROM claim_events "
        "WHERE claim_id = ? AND detail_public != '' ORDER BY id",
        (claim_id,))
    return [{"at": r["at"], "what": r["detail_public"],
             "by": ACTOR_PUBLIC.get(r["actor"], "the claims team")} for r in rows]


@app.get("/api/customer/claims/<claim_id>")
def customer_claim(claim_id):
    """The customer app's read view. Two factors are required: the claim
    ID *and* the policy number it was filed under -- claim IDs run in an
    unbroken sequence, so a lone ID would let anyone walk CL-0101,
    CL-0102, ... and read strangers' claims. Returns only what a
    customer needs: status, claim basics, vehicle, documents and a
    safe-worded timeline. No notes, no ops reasons, no premium/NCB/IDV
    or other internal policy fields."""
    policy_no = (request.args.get("policy_no") or "").strip().upper()
    if not policy_no:
        return err("Add the policy number: ?policy_no=... . We verify the "
                   "claim ID and policy together.", 400, "missing_policy_no")
    with db.connect() as conn:
        row = conn.execute(
            """SELECT c.*, p.holder_first_name, p.make_model, p.reg_no,
                      g.name AS garage_name, g.city AS garage_city,
                      g.network AS garage_network
               FROM claims c
               JOIN policies p ON p.policy_no = c.policy_no
               JOIN garages g ON g.garage_id = c.garage_id
               WHERE c.claim_id = ?""", (claim_id,)).fetchone()
        # One uniform answer for "no such claim" and "not your claim":
        # an outsider must not be able to tell a real claim ID from a
        # wrong policy number.
        if row is None or row["policy_no"].strip().upper() != policy_no:
            return err("No claim found for those details.", 404, "not_found")
        submitted = json.loads(row["documents_submitted"])
        estimate = json.loads(row["estimate"])
        return jsonify({
            "claim_id": row["claim_id"],
            "status": row["status"],
            "claim_type": row["claim_type"],
            "incident_date": row["incident_date"],
            "description": row["description"],
            "policy": {
                "policy_no": row["policy_no"],
                "holder_first_name": row["holder_first_name"],
                "make_model": row["make_model"],
                "reg_no": row["reg_no"],
            },
            "garage": {
                "name": row["garage_name"],
                "city": row["garage_city"],
                "network": bool(row["garage_network"]),
            },
            "documents_submitted": submitted,
            "required_documents": rules.REQUIRED_DOCS.get(row["claim_type"], []),
            "missing_documents": rules.missing_documents(row["claim_type"], submitted),
            "estimate": estimate,
            "estimate_total_inr": estimate_total(estimate),
            "estimated_payable_inr": row["estimated_payable_inr"],
            "payout_breakdown": (json.loads(row["payout_breakdown"])
                                 if row["payout_breakdown"] else None),
            "approved_amount_inr": row["approved_amount_inr"],
            "officer_reason": row["officer_reason"],
            "timeline": customer_timeline(conn, claim_id),
        })


# ---------------------------------------------------------------- ops actions


@app.patch("/api/claims/<claim_id>")
def update_status(claim_id):
    blocked = ops_guard()
    if blocked:
        return blocked
    body = request.get_json(silent=True) or {}
    new_status = (body.get("status") or "").strip()
    if new_status not in rules.STATUSES:
        return err("Unknown status. Pick from: " + ", ".join(rules.STATUSES))
    with db.connect() as conn:
        row = conn.execute("SELECT status, officer_reason, payout_breakdown, "
                           "approved_amount_inr FROM claims WHERE claim_id = ?",
                           (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        old = row["status"]
        if old == new_status:
            return err(f"Claim is already {new_status}.", 409, "conflict")
        allowed = rules.TRANSITIONS.get(old, set())
        if new_status not in allowed:
            return err(
                f"A claim in {old} can't move straight to {new_status}. "
                f"Allowed next steps: " + (", ".join(sorted(allowed)) or "none — this status is final"),
                409, "invalid_transition")
        # The reason is customer-facing by product decision: it explains
        # the decision to the policyholder. Notes remain internal.
        reason = (body.get("reason") or "").strip()
        officer_reason = reason or row["officer_reason"]
        # A human approving a claim the engine scored ₹0 (e.g. overriding
        # a rejection recommendation) pays what the engine's breakdown
        # said it would — not zero. The human decision is the money.
        approved_amount = row["approved_amount_inr"]
        if new_status in rules.APPROVED_LIKE and approved_amount is None:
            payable = None
            if row["payout_breakdown"]:
                payable = json.loads(row["payout_breakdown"]).get("estimated_payable_inr")
            approved_amount = payable if payable is not None else 0
        conn.execute(
            "UPDATE claims SET status = ?, status_updated_at = ?, officer_reason = ?, "
            "approved_amount_inr = ? WHERE claim_id = ?",
            (new_status, now_str(), officer_reason, approved_amount, claim_id))
        detail = f"Status changed from {old} to {new_status}"
        public = f"Moved from {old} to {new_status}"
        if reason:
            detail += f" -- {reason}"
            public += f" — {reason}"
        # The customer sees THAT the status moved and the officer's
        # reason; internal note text never reaches them.
        add_event(conn, claim_id, body.get("actor") or "ops", "STATUS_CHANGED",
                  detail, public)
        # B4 for human decisions: approvals tell the customer, docs-pending
        # nudges, NCB advisories — and rejections still send NOTHING
        # automatically (a human has chosen the words offline, or will).
        template = {"DOCS_PENDING": "DOCS_MISSING",
                    "FAST_TRACK_APPROVED": "APPROVED",
                    "APPROVED": "APPROVED",
                    "CUSTOMER_CONFIRMATION_PENDING": "NCB_ADVISORY"}.get(new_status)
        if template:
            add_notification(conn, claim_id, template)
    return claim_detail(claim_id)


@app.post("/api/claims/<claim_id>/notes")
def add_note(claim_id):
    blocked = ops_guard()
    if blocked:
        return blocked
    body = request.get_json(silent=True) or {}
    text = (body.get("text") or "").strip()
    if not text:
        return err("Note text is required.")
    with db.connect() as conn:
        row = conn.execute("SELECT 1 FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        conn.execute(
            "INSERT INTO notes (claim_id, at, author, text) VALUES (?,?,?,?)",
            (claim_id, now_str(), (body.get("author") or "Ops team"), text))
        add_event(conn, claim_id, body.get("actor") or "ops", "NOTE_ADDED",
                  "Internal note added", "Update from the claims team")
    return claim_detail(claim_id)


@app.post("/api/claims/<claim_id>/documents")
def add_documents(claim_id):
    body = request.get_json(silent=True) or {}
    docs = body.get("documents") or []
    if not isinstance(docs, list) or not docs:
        return err("Send the documents being added, e.g. {\"documents\": [\"FIR\"]}.")
    if any(d not in rules.DOC_CODES for d in docs):
        return err("Unknown document code. Valid codes: " + ", ".join(rules.DOC_CODES))
    # Same two-factor rule as reading: claim ID + policy number. Writing
    # documents to a stranger's claim would be worse than reading it.
    policy_no = (body.get("policy_no") or "").strip().upper()
    if not policy_no:
        return err("Send policy_no with the documents -- we verify the claim "
                   "ID and policy together.", 400, "missing_policy_no")
    with db.connect() as conn:
        row = conn.execute(
            "SELECT claim_type, policy_no, documents_submitted FROM claims WHERE claim_id = ?",
            (claim_id,)).fetchone()
        if row is None or row["policy_no"].strip().upper() != policy_no:
            return err("No claim found for those details.", 404, "not_found")
        submitted = json.loads(row["documents_submitted"])
        added = [d for d in docs if d not in submitted]
        if not added:
            return err("Those documents are already on the claim.", 409, "conflict")
        submitted += added
        conn.execute("UPDATE claims SET documents_submitted = ? WHERE claim_id = ?",
                     (json.dumps(submitted), claim_id))
        add_event(conn, claim_id, "customer", "DOCS_ADDED",
                  "Submitted: " + ", ".join(added),
                  "You sent: " + ", ".join(added))
        missing = rules.missing_documents(row["claim_type"], submitted)

        # Docs complete on a DOCS_PENDING claim -> re-triage from scratch.
        # Flags are RECOMPUTED, never reused: a seeded claim reported 25
        # days late must hit R5 (LATE_INTIMATION) here exactly as it would
        # have at filing. The full R1-R8 chain runs — R1/R2 re-checks are
        # free (policy and declarations haven't changed) and it keeps one
        # code path for engine-trialed and seeded claims alike.
        claim = conn.execute("SELECT * FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if not missing and claim["status"] in ("DOCS_PENDING", "SUBMITTED") and claim["payout_breakdown"]:
            policy = conn.execute("SELECT * FROM policies WHERE policy_no = ?",
                                  (claim["policy_no"],)).fetchone()
            garage = conn.execute("SELECT network FROM garages WHERE garage_id = ?",
                                  (claim["garage_id"],)).fetchone()
            breakdown = json.loads(claim["payout_breakdown"])
            payable = breakdown["estimated_payable_inr"]
            prior = prior_approved_count(conn, claim["policy_no"], claim_id,
                                         policy["start_date"], policy["end_date"])
            fresh_flags = compute_flags(
                dict(policy), claim["claim_type"], claim["incident_date"],
                claim["reported_at"], breakdown["gross_estimate_inr"], payable,
                prior, duplicate_count(conn, claim["policy_no"], claim_id,
                                       claim["incident_date"]))
            status, extra_flags, reason = triage(
                dict(policy), claim["incident_date"],
                json.loads(claim["declarations"]), claim["claim_type"],
                [], fresh_flags, payable, bool(garage and garage["network"]))
            all_flags = fresh_flags + [f for f in extra_flags if f not in fresh_flags]
            if status == "REJECT_RECOMMENDED":
                payable = 0
            conn.execute(
                """UPDATE claims SET status = ?, status_updated_at = ?,
                          estimated_payable_inr = ?, flags = ? WHERE claim_id = ?""",
                (status, now_str(), payable, json.dumps(all_flags), claim_id))
            template = CONTRACT_TEMPLATES.get(status)
            if template:
                add_notification(conn, claim_id, template)
            add_event(conn, claim_id, "engine", "TRIAGED", reason,
                      PUBLIC_ENGINE_WORDING.get(status, ""))
    return jsonify({"ok": True, "documents_submitted": submitted, "missing_documents": missing})


@app.post("/api/customer/claims/<claim_id>/confirmation")
def confirm_claim(claim_id):
    """Resolve an NCB advisory (R6): the customer was told the payout is
    smaller than the no-claim bonus they'd lose — now they decide.
      proceed  -> the claim resumes at R7 (fast-track or manual review)
      withdraw -> the claim closes as WITHDRAWN, NCB stays intact
    Two-factor like every customer write: claim ID + policy number."""
    body = request.get_json(silent=True) or {}
    policy_no = (body.get("policy_no") or "").strip().upper()
    decision = (body.get("decision") or "").strip().lower()
    if not policy_no:
        return err("Send policy_no — we verify the claim ID and policy together.",
                   400, "missing_policy_no")
    if decision not in ("proceed", "withdraw"):
        return err('decision must be "proceed" or "withdraw".')
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None or row["policy_no"].strip().upper() != policy_no:
            return err("No claim found for those details.", 404, "not_found")
        if row["status"] != "CUSTOMER_CONFIRMATION_PENDING":
            return err(f"This claim isn't waiting for a confirmation — it's {row['status']}.",
                       409, "conflict")
        now = now_str()
        if decision == "withdraw":
            conn.execute(
                "UPDATE claims SET status = 'WITHDRAWN', status_updated_at = ? WHERE claim_id = ?",
                (now, claim_id))
            add_event(conn, claim_id, "customer", "WITHDRAWN",
                      "Customer withdrew the claim after the NCB advisory",
                      "You chose to withdraw this claim. Your No-Claim Bonus stays "
                      "intact, and you can file again anytime.")
            return jsonify({"ok": True, "status": "WITHDRAWN"})

        # proceed: the advisory question was only ever "is it worth it?"
        # — with that answered yes, the claim resumes at R7 (small claim
        # at a network garage -> fast track) or R8.
        policy = conn.execute("SELECT * FROM policies WHERE policy_no = ?",
                              (policy_no,)).fetchone()
        garage = conn.execute("SELECT network FROM garages WHERE garage_id = ?",
                              (row["garage_id"],)).fetchone()
        breakdown = json.loads(row["payout_breakdown"]) if row["payout_breakdown"] else {}
        payable = breakdown.get("estimated_payable_inr", row["estimated_payable_inr"] or 0)
        if payable <= FAST_TRACK_LIMIT_INR and garage and garage["network"]:
            status = "FAST_TRACK_APPROVED"
            reason = (f"R7: customer accepted the NCB advisory; payout "
                      f"Rs {payable:,} <= Rs {FAST_TRACK_LIMIT_INR:,} at a "
                      f"network garage -> fast track")
        else:
            status = "MANUAL_REVIEW"
            reason = (f"R8: customer accepted the NCB advisory; payout "
                      f"Rs {payable:,} needs a human sign-off")
        conn.execute(
            "UPDATE claims SET status = ?, status_updated_at = ? WHERE claim_id = ?",
            (status, now, claim_id))
        template = CONTRACT_TEMPLATES.get(status)
        if template:
            add_notification(conn, claim_id, template)
        add_event(conn, claim_id, "engine", "TRIAGED", reason,
                  PUBLIC_ENGINE_WORDING.get(status, ""))
        return jsonify({"ok": True, "status": status})


# ---------------------------------------------------------------- boot

if __name__ == "__main__":
    db.init_db()
    app.run(host="0.0.0.0", port=8000, threaded=True, use_reloader=False)
