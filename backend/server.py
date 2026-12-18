"""ClaimDesk backend API -- shared by the customer, ops, and garage portals.

Run directly (python backend/server.py) or via run.py. Port 8000.
The three contract endpoints (POST /api/admin/reset, POST /api/claims,
POST /api/admin/run-sla) are what the judges' check_practice.py calls.
"""
import asyncio
import json
import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Annotated, Any

from fastapi import Body, FastAPI, Header, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic.json_schema import models_json_schema

import attention
import clock
import db
import rules
from agent import copilot, filing
from agent import llm as agent_llm
from clock import now_str, today_str  # one place that knows about time
from engine import sla as engine_sla
from engine.flags import compute_flags
from engine.payout import compute_payout
from engine.triage import FAST_TRACK_LIMIT_INR
from engine.triage import triage
import schemas
from schemas import ApiError, ClaimSubmission, FiledClaim, SlaRequest, SlaResult

logger = logging.getLogger(__name__)
JsonBody = Annotated[dict[str, Any] | None, Body()]


def run_sla(now):
    with db.connect(write=True) as conn:
        return engine_sla.run_sla(conn, now)


async def schedule_sla(interval_seconds, stop):
    while True:
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval_seconds)
            return
        except asyncio.TimeoutError:
            pass

        now = now_str()
        try:
            actions = await run_in_threadpool(run_sla, now)
            if actions:
                logger.info("SLA actions at %s: %s", now, actions)
        except Exception:
            logger.exception("Scheduled SLA job failed")


@asynccontextmanager
async def lifespan(_app):
    await run_in_threadpool(db.init_db)
    interval_hours = float(os.environ.get("CLAIMDESK_SLA_INTERVAL", "6"))
    if interval_hours <= 0:
        yield
        return

    stop = asyncio.Event()
    task = asyncio.create_task(schedule_sla(interval_hours * 3600, stop))
    try:
        yield
    finally:
        stop.set()
        await task


app = FastAPI(
    title="ClaimDesk API",
    lifespan=lifespan,
    responses={"4XX": {"model": ApiError, "description": "Invalid request or claim action"}},
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "HEAD", "POST", "PATCH", "OPTIONS"],
    allow_headers=["Content-Type", "X-Garage-Id", "X-Filename"],
)


@app.exception_handler(RequestValidationError)
async def validation_error(_request, exc):
    issue = exc.errors()[0]
    if issue["type"] == "json_invalid":
        return err("Send a valid JSON object.")
    field = ".".join(str(part) for part in issue["loc"] if part != "body")
    return err(f"{field or 'Request body'}: {issue['msg']}")


# ---------------------------------------------------------------- helpers


def err(message, status=400, code="bad_request"):
    return JSONResponse({"error": {"code": code, "message": message}}, status_code=status)


# The garage portal is open in this demo too (same reasoning as ops:
# judges click through it). X-Garage-Id is scoping, not auth — it
# selects whose jobs the portal shows, so workshop G-01 still only
# ever sees the cars sent to G-01.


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
        # Ops-side garage estimate request (None if never requested).
        "garage_request": (json.loads(row["garage_request"])
                           if row["garage_request"] else None),
    }


def estimate_total(estimate):
    return sum(int(line.get("amount_inr", 0)) for line in estimate)


SIGNAL_ACTIONS = ("TRIAGED", "REVIEW_FLAG", "GARAGE_ESTIMATE_RECEIVED")


def audit_signals(conn, claim_ids):
    """The few audit events the attention summary reads, per claim:
    latest TRIAGED, every REVIEW_FLAG, latest GARAGE_ESTIMATE_RECEIVED.
    One query for the whole queue."""
    out = {cid: {"TRIAGED": None, "REVIEW_FLAG": [], "GARAGE_ESTIMATE_RECEIVED": None}
           for cid in claim_ids}
    if not claim_ids:
        return out
    marks = ", ".join("?" for _ in claim_ids)
    acts = ", ".join("?" for _ in SIGNAL_ACTIONS)
    rows = conn.execute(
        f"""SELECT claim_id, at, action, detail FROM claim_events
            WHERE claim_id IN ({marks}) AND action IN ({acts}) ORDER BY id""",
        (*claim_ids, *SIGNAL_ACTIONS))
    for r in rows:
        sig = out[r["claim_id"]]
        if r["action"] == "REVIEW_FLAG":
            sig["REVIEW_FLAG"].append(r["detail"])
        else:
            sig[r["action"]] = {"at": r["at"], "detail": r["detail"]}
    return out


def ops_summary(claim, signals, now):
    """Fields the ops screens use to scan a claim: why it needs attention,
    whose move it is, the engine rule behind the current recommendation."""
    return {
        "attention": attention.assess(claim, signals, now),
        "triage": attention.triage_summary(signals.get("TRIAGED")),
    }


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
    # An empty customer estimate means "unpriced": triage must not
    # auto-approve at Rs 0 (the workshop prices this claim).
    est_lines = json.loads(claim["estimate"])
    status, extra_flags, reason = triage(
        dict(policy), claim["incident_date"], json.loads(claim["declarations"]),
        claim["claim_type"], missing, flags,
        payable if est_lines else None, garage_network)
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


# ---------------------------------------------------------------- meta


@app.get("/api/health", responses={200: {"model": schemas.Health}})
def health():
    with db.connect() as conn:
        count = conn.execute("SELECT COUNT(*) FROM claims").fetchone()[0]
    return {"ok": True, "claims": count, "today": today_str()}


@app.get("/")
def index():
    """Friendly landing for anyone who opens the API root in a browser —
    the three portals live on their own ports and API docs are at /docs."""
    return {
        "service": "ClaimDesk backend API",
        "docs": "/docs",
        "apps": {
            "customer": "http://localhost:3000",
            "ops": "http://localhost:3001",
            "garage": "http://localhost:3002",
        },
        "api_sample": [
            "GET /api/meta",
            "POST /api/claims",
            "GET /api/claims/<id>",
            "GET /api/garages",
        ],
    }


@app.get("/api/meta", responses={200: {"model": schemas.Meta}})
def meta():
    return {
        "statuses": rules.STATUSES,
        "claim_types": rules.CLAIM_TYPES,
        "part_types": rules.PART_TYPES,
        "causes": rules.CAUSES,
        "doc_codes": rules.DOC_CODES,
        "required_documents": rules.REQUIRED_DOCS,
    }


# ---------------------------------------------------------------- reference data


@app.get("/api/policies", responses={200: {"model": schemas.PolicyLookup}})
def lookup_policy(policy_no: str = "", reg_no: str = ""):
    policy_no = policy_no.strip().upper()
    reg_no = reg_no.strip().upper()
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
        return {"policy": p}


@app.get("/api/garages", responses={200: {"model": schemas.GarageList}})
def garages():
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM garages ORDER BY city, name").fetchall()
    out = [dict(r) | {"network": bool(r["network"])} for r in rows]
    return {"garages": out}


# ---------------------------------------------------------------- contract endpoints


@app.post("/api/admin/reset", responses={200: {"model": schemas.Ok}})
def reset():
    db.init_db(force=True)
    return {"ok": True}


@app.post("/api/claims", status_code=201, response_model=FiledClaim)
def file_claim(body: ClaimSubmission | None = None):
    return _file_claim_core(body.model_dump(exclude_unset=True) if body else {})


def _file_claim_core(body):
    """The one true filing path — used by the contract endpoint, the L3
    filing assistant and anything else that files a claim. One validation,
    one write path, one audit trail."""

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
        # Keep the report date in the demo's dataset so filing and late
        # intimation rules still work after the fixture date has passed.
        reported_at = body.get("reported_at") or clock.report_now_str()
        try:
            reported = datetime.strptime(reported_at, "%Y-%m-%dT%H:%M:%S")
        except (TypeError, ValueError):
            raise ValueError("reported_at must look like 2026-12-12T18:00:00.")
        if reported.date() > clock.today():
            raise ValueError("reported_at can't be in the future.")
    except ValueError as e:
        return err(str(e))

    with db.connect(write=True) as conn:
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
        return contract_response(conn, claim)


@app.post("/api/admin/run-sla", response_model=SlaResult)
def run_sla_endpoint(body: SlaRequest | None = None):
    """B5 on demand: apply S1-S3 as of the given `now`. Deterministic —
    the same now always produces the same actions."""
    now = (body.now if body else None) or now_str()
    try:
        datetime.strptime(now, "%Y-%m-%dT%H:%M:%S")
    except (TypeError, ValueError):
        return err("now must look like 2026-12-12T18:00:00.")
    return {"actions": run_sla(now)}


# ---------------------------------------------------------------- queue + detail


SORTS = {
    "newest": "c.reported_at DESC, c.claim_id DESC",
    "oldest": "c.reported_at ASC, c.claim_id ASC",
    "waiting": "c.status_updated_at ASC, c.claim_id ASC",   # longest waiting first
    "updated": "c.status_updated_at DESC, c.claim_id DESC",
}


@app.get("/api/claims", responses={200: {"model": schemas.ClaimQueue}})
def list_claims(
    status: str = "",
    claim_type: Annotated[str, Query(alias="type")] = "",
    q: str = "",
    sort: str = "newest",
):
    status, claim_type, q = status.strip(), claim_type.strip(), q.strip()
    sort_sql = SORTS.get(sort, SORTS["newest"])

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
    sql += f" ORDER BY {sort_sql}"

    with db.connect() as conn:
        rows = conn.execute(sql, params).fetchall()
        signals = audit_signals(conn, [r["claim_id"] for r in rows])
        now = now_str()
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
            breakdown = json.loads(r["payout_breakdown"]) if r["payout_breakdown"] else None
            d |= ops_summary(d | {"payout_breakdown": breakdown},
                             signals[r["claim_id"]], now)
            d["payout_source"] = attention.payout_source(breakdown, d["estimate"])
            out.append(d)
    return {"claims": out, "count": len(out)}


@app.get("/api/claims/{claim_id}", responses={200: {"model": schemas.ClaimDetail}})
def claim_detail(claim_id: str):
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
        breakdown = json.loads(row["payout_breakdown"]) if row["payout_breakdown"] else None
        summary = ops_summary(
            claim | {"payout_breakdown": breakdown,
                     "missing_documents": rules.missing_documents(claim["claim_type"], submitted)},
            audit_signals(conn, [claim_id])[claim_id], now_str())
        return {
            **summary,
            "allowed_next_statuses": attention.allowed_next(claim["status"]),
            "payout_source": attention.payout_source(breakdown, estimate),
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
            "photo": _photo_meta(conn, claim_id),
            "doc_photos": {
                "driving_licence": _photo_meta(conn, claim_id, "driving_licence"),
                "rc": _photo_meta(conn, claim_id, "rc"),
            },
        }


# ---------------------------------------------------------------- damage photo

MAX_PHOTO_BYTES = 5 * 1024 * 1024  # 5 MB

# Real image formats are decided by magic bytes, never by the filename —
# a renamed .exe is not a photograph.
IMAGE_SIGNATURES = (
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"GIF8", "image/gif"),
)


def sniff_image(data):
    """Return the true content type from magic bytes, or None if this
    isn't a format we accept (WebP's RIFF container needs the offset
    check; JPEG/PNG/GIF are simple prefixes)."""
    for sig, ctype in IMAGE_SIGNATURES:
        if data.startswith(sig):
            return ctype
    if len(data) > 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _photo_meta(conn, claim_id, kind="damage"):
    row = conn.execute(
        "SELECT filename, content_type, size_bytes, uploaded_at"
        " FROM claim_photos WHERE claim_id = ? AND kind = ?",
        (claim_id, kind)).fetchone()
    return dict(row) if row else None


# Photo kinds: the damage photo goes to officer AND workshop; the
# licence and RC photos are identity documents for the OFFICER only —
# a workshop verifying a repair quote has no business with them.
PHOTO_KINDS = {
    "damage": "Damage photo",
    "driving_licence": "Driving licence photo",
    "rc": "Vehicle RC photo",
}
OFFICER_ONLY_KINDS = {"driving_licence", "rc"}


@app.post(
    "/api/claims/{claim_id}/photo",
    responses={200: {"model": schemas.PhotoUploadResult}},
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}
            },
        },
    },
)
async def upload_photo(
    claim_id: str,
    request: Request,
    kind: str = "damage",
    filename: str = "",
    upload_filename: Annotated[str, Header(alias="X-Filename")] = "",
):
    """Customer attaches a photo: kind=damage (default) | driving_licence
    | rc — one per kind, re-upload replaces. Accepted: real
    JPEG/PNG/WebP/GIF by magic bytes, <= 5 MB. Stored in SQLite so a
    reset wipes it with everything else."""
    kind = (kind or "damage").strip()
    if kind not in PHOTO_KINDS:
        return err("Unknown photo kind. Use one of: " + ", ".join(PHOTO_KINDS),
                   400, "bad_request")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > MAX_PHOTO_BYTES:
            return err("Photo is over the 5 MB limit — pick a smaller one.",
                       413, "too_large")
        raw.extend(chunk)
    if not raw:
        return err("No photo data received.", 400, "bad_request")
    ctype = sniff_image(raw)
    if ctype is None:
        return err("That file isn't a photo we can read (JPEG, PNG, WebP or GIF).",
                   400, "unsupported_media_type")
    filename = (upload_filename or filename or f"{kind}-photo").strip()[:120]
    return await run_in_threadpool(store_photo, claim_id, kind, filename, ctype, bytes(raw))


def store_photo(claim_id, kind, filename, ctype, raw):
    with db.connect(write=True) as conn:
        row = conn.execute("SELECT claim_id FROM claims WHERE claim_id = ?",
                           (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        conn.execute(
            """INSERT INTO claim_photos (claim_id, kind, filename, content_type,
                                         size_bytes, data, uploaded_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(claim_id, kind) DO UPDATE SET
                 filename=excluded.filename, content_type=excluded.content_type,
                 size_bytes=excluded.size_bytes, data=excluded.data,
                 uploaded_at=excluded.uploaded_at""",
            (claim_id, kind, filename, ctype, len(raw), raw, now_str()))
        add_event(conn, claim_id, "customer", "PHOTO_ADDED",
                  f"{PHOTO_KINDS[kind]} attached to the claim.")
    return {"ok": True, "photo": {
        "kind": kind, "filename": filename, "content_type": ctype,
        "size_bytes": len(raw)}}


@app.get(
    "/api/claims/{claim_id}/photo",
    response_class=Response,
    responses={
        200: {
            "description": "Photo bytes",
            "content": {
                f"image/{kind}": {"schema": {"type": "string", "format": "binary"}}
                for kind in ("jpeg", "png", "webp", "gif")
            },
        },
    },
)
def serve_photo(
    claim_id: str,
    kind: str = "damage",
    garage_id: Annotated[str, Header(alias="X-Garage-Id")] = "",
):
    """Ops (open, like the rest of the ops surface) reads any kind; the
    named garage (X-Garage-Id must scope the job) reads ONLY the damage
    photo — licence/RC identity documents answer 404 to a workshop, the
    same uniform wording as a missing photo, so a probing garage can't
    even tell whether one exists."""
    kind = (kind or "damage").strip()
    if kind not in PHOTO_KINDS:
        return err("Unknown photo kind. Use one of: " + ", ".join(PHOTO_KINDS),
                   400, "bad_request")
    with db.connect() as conn:
        garage_id = garage_id.strip()
        if garage_id and kind in OFFICER_ONLY_KINDS:
            # A workshop asking for an identity document: same answer as
            # "no photo", regardless of whether one exists.
            return err("No photo on this claim.", 404, "not_found")
        row = conn.execute(
            "SELECT content_type, data FROM claim_photos WHERE claim_id = ? AND kind = ?",
            (claim_id, kind)).fetchone()
        if row is None:
            return err("No photo on this claim.", 404, "not_found")
        if garage_id:
            owner = conn.execute("SELECT garage_id FROM claims WHERE claim_id = ?",
                                 (claim_id,)).fetchone()
            if owner is None or owner["garage_id"] != garage_id:
                return err("No such garage — pick a workshop first.",
                           404, "not_found")
    return Response(row["data"], media_type=row["content_type"],
                    headers={"Cache-Control": "no-store"})


@app.get("/api/claims/{claim_id}/timeline", responses={200: {"model": schemas.OpsTimeline}})
def claim_timeline(claim_id: str):
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        events = [dict(e) for e in conn.execute(
            "SELECT at, actor, action, detail FROM claim_events WHERE claim_id = ? ORDER BY id",
            (claim_id,))]
    return {"claim_id": claim_id, "status": row["status"], "events": events}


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


@app.get("/api/customer/claims/{claim_id}", responses={200: {"model": schemas.CustomerClaim}})
def customer_claim(claim_id: str, policy_no: str = ""):
    """The customer app's read view. Two factors are required: the claim
    ID *and* the policy number it was filed under -- claim IDs run in an
    unbroken sequence, so a lone ID would let anyone walk CL-0101,
    CL-0102, ... and read strangers' claims. Returns only what a
    customer needs: status, claim basics, vehicle, documents and a
    safe-worded timeline. No notes, no ops reasons, no premium/NCB/IDV
    or other internal policy fields."""
    policy_no = policy_no.strip().upper()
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
        return {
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
            "photo_attached": _photo_meta(conn, claim_id) is not None,
            "timeline": customer_timeline(conn, claim_id),
        }


# ---------------------------------------------------------------- ops actions


@app.patch("/api/claims/{claim_id}", responses={200: {"model": schemas.ClaimDetail}})
def update_status(claim_id: str, body: JsonBody = None):
    body = body or {}
    new_status = (body.get("status") or "").strip()
    if new_status not in rules.STATUSES:
        return err("Unknown status. Pick from: " + ", ".join(rules.STATUSES))
    with db.connect(write=True) as conn:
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
        # The approved amount is ALWAYS the engine's current estimate at
        # the moment of the decision. Approving (or settling) after a
        # garage estimate re-priced the claim pays the verified number,
        # and re-approving refreshes a stale capture — e.g. a claim
        # approved while the customer's estimate was empty (₹0), then
        # re-priced by the workshop. The human decision is the money,
        # and the money is whatever the latest verified breakdown says.
        approved_amount = row["approved_amount_inr"]
        if new_status in rules.APPROVED_LIKE:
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


@app.post("/api/claims/{claim_id}/notes", responses={200: {"model": schemas.ClaimDetail}})
def add_note(claim_id: str, body: JsonBody = None):
    body = body or {}
    text = (body.get("text") or "").strip()
    if not text:
        return err("Note text is required.")
    with db.connect(write=True) as conn:
        row = conn.execute("SELECT 1 FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        conn.execute(
            "INSERT INTO notes (claim_id, at, author, text) VALUES (?,?,?,?)",
            (claim_id, now_str(), (body.get("author") or "Ops team"), text))
        add_event(conn, claim_id, body.get("actor") or "ops", "NOTE_ADDED",
                  "Internal note added", "Update from the claims team")
    return claim_detail(claim_id)


@app.post("/api/claims/{claim_id}/documents", responses={200: {"model": schemas.DocumentsResult}})
def add_documents(claim_id: str, body: JsonBody = None):
    body = body or {}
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
    with db.connect(write=True) as conn:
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
    return {"ok": True, "documents_submitted": submitted, "missing_documents": missing}


@app.post("/api/customer/claims/{claim_id}/confirmation", responses={200: {"model": schemas.ConfirmationResult}})
def confirm_claim(claim_id: str, body: JsonBody = None):
    """Resolve an NCB advisory (R6): the customer was told the payout is
    smaller than the no-claim bonus they'd lose — now they decide.
      proceed  -> the claim resumes at R7 (fast-track or manual review)
      withdraw -> the claim closes as WITHDRAWN, NCB stays intact
    Two-factor like every customer write: claim ID + policy number."""
    body = body or {}
    policy_no = (body.get("policy_no") or "").strip().upper()
    decision = (body.get("decision") or "").strip().lower()
    if not policy_no:
        return err("Send policy_no — we verify the claim ID and policy together.",
                   400, "missing_policy_no")
    if decision not in ("proceed", "withdraw"):
        return err('decision must be "proceed" or "withdraw".')
    with db.connect(write=True) as conn:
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
            return {"ok": True, "status": "WITHDRAWN"}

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
        return {"ok": True, "status": status}


# ---------------------------------------------------------------- garage portal


@app.post("/api/claims/{claim_id}/garage-request", responses={200: {"model": schemas.ClaimDetail}})
def request_garage_estimate(claim_id: str, body: JsonBody = None):
    """Ops sends a claim to a garage for an itemised, at-market repair
    estimate. The claim moves to GARAGE_ESTIMATE_PENDING and the named
    garage sees it in their portal. Allowed from ANY active status —
    the engine's filing-time call is priced off the customer's own
    estimate, so the officer can always demand verified numbers before
    deciding. Only closed claims (REJECTED / SETTLED / AUTO_CLOSED /
    WITHDRAWN) and claims already waiting for an estimate are blocked."""
    body = body or {}
    garage_id = (body.get("garage_id") or "").strip()
    note = (body.get("note") or "").strip()
    with db.connect(write=True) as conn:
        row = conn.execute("SELECT * FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        if row["status"] in rules.TERMINALS:
            return err(
                f"{claim_id} is closed ({row['status']}) — there is nothing "
                "left to estimate.", 409, "invalid_transition")
        if row["status"] == "GARAGE_ESTIMATE_PENDING":
            return err(
                f"{claim_id} is already waiting for a garage estimate.",
                409, "conflict")
        garage = conn.execute("SELECT * FROM garages WHERE garage_id = ?",
                              (garage_id,)).fetchone() if garage_id else None
        if garage is None:
            return err("Pick a garage to send this claim to.", 400, "unknown_garage")
        request_data = {
            "garage_id": garage["garage_id"],
            "garage_name": garage["name"],
            "requested_at": now_str(),
            "requested_by": body.get("actor") or "ops",
            "note": note,
            "estimate": None,      # garage fills this in
            "submitted_at": None,
            "total_inr": None,
        }
        conn.execute(
            "UPDATE claims SET status = 'GARAGE_ESTIMATE_PENDING', "
            "status_updated_at = ?, garage_request = ? WHERE claim_id = ?",
            (now_str(), json.dumps(request_data), claim_id))
        add_notification(conn, claim_id, "GARAGE_REQUESTED", to_role="garage",
                         payload=json.dumps({"garage_id": garage["garage_id"],
                                             "claim_id": claim_id}))
        add_event(conn, claim_id, "ops", "GARAGE_REQUESTED",
                  f"Estimate requested from {garage['name']} "
                  f"({garage['garage_id']})" + (f" -- {note}" if note else ""),
                  f"Your car is with {garage['name']} for a detailed repair "
                  "estimate. We'll finalise your payout as soon as they send it.")
    return claim_detail(claim_id)


def _garage_identity(conn, garage_id):
    """Which workshop is asking? X-Garage-Id is scoping, not auth
    (demo): it selects whose jobs the portal shows. A missing or
    unknown id is a plain lookup failure — uniform 404, no oracle."""
    garage_id = garage_id.strip()
    garage = conn.execute("SELECT * FROM garages WHERE garage_id = ?",
                          (garage_id,)).fetchone() if garage_id else None
    if garage is None:
        return None, err("No such garage — pick a workshop first.",
                         404, "not_found")
    return garage, None


def _garage_job_dict(row):
    """What a workshop sees about a car sent to them: the damage, the
    car, the customer's own estimate to price against. No premiums, no
    IDV, no NCB — the garage prices parts and labour, nothing else."""
    req = json.loads(row["garage_request"]) if row["garage_request"] else {}
    return {
        "claim_id": row["claim_id"],
        "claim_type": row["claim_type"],
        "incident_date": row["incident_date"],
        "description": row["description"],
        "documents_submitted": json.loads(row["documents_submitted"]),
        "customer_estimate": json.loads(row["estimate"]),
        "customer_estimate_total_inr": estimate_total(json.loads(row["estimate"])),
        "requested_at": req.get("requested_at"),
        "note": req.get("note"),
        "estimate_submitted": bool(req.get("estimate")),
        "holder_first_name": row["holder_first_name"],
        "make_model": row["make_model"],
        "reg_no": row["reg_no"],
        "first_registration_date": row["first_registration_date"],
    }


@app.get("/api/garage/jobs", responses={200: {"model": schemas.GarageJobs}})
def garage_jobs(garage_id: Annotated[str, Header(alias="X-Garage-Id")] = ""):
    """The garage portal's worklist: cars sent to THIS garage for a
    verified estimate (status GARAGE_ESTIMATE_PENDING)."""
    with db.connect() as conn:
        garage, gerr = _garage_identity(conn, garage_id)
        if gerr:
            return gerr
        rows = conn.execute(
            """SELECT c.*, p.holder_first_name, p.make_model, p.reg_no,
                      p.first_registration_date
               FROM claims c
               JOIN policies p ON p.policy_no = c.policy_no
               WHERE c.status = 'GARAGE_ESTIMATE_PENDING'
               ORDER BY c.status_updated_at""",
        ).fetchall()
        jobs = []
        for row in rows:
            req = json.loads(row["garage_request"]) if row["garage_request"] else {}
            if req.get("garage_id") != garage["garage_id"]:
                continue  # another workshop's car
            d = _garage_job_dict(row)
            d["photo"] = _photo_meta(conn, row["claim_id"])
            d["garage_name"] = garage["name"]
            jobs.append(d)
    return {"garage": {"garage_id": garage["garage_id"], "name": garage["name"],
                               "city": garage["city"]},
                    "jobs": jobs, "count": len(jobs)}


@app.post("/api/garage/jobs/{claim_id}/estimate", responses={200: {"model": schemas.GarageEstimateResult}})
def garage_submit_estimate(
    claim_id: str,
    garage_id: Annotated[str, Header(alias="X-Garage-Id")] = "",
    body: JsonBody = None,
):
    """The workshop's verified, itemised estimate: every damaged part
    with its at-market price. The engine then applies the same Part A
    rules (depreciation by part type and car age, zero-dep, deductible)
    to THESE numbers, so the officer and the customer both see a payout
    grounded in the garage's real quote."""
    body = body or {}
    lines = body.get("lines") or []
    note = (body.get("note") or "").strip()
    if not isinstance(lines, list) or not lines:
        return err("Send at least one estimate line: "
                   '{"lines": [{"item": "Bumper", "part_type": "plastic", "amount_inr": 7000}]}')
    cleaned = []
    for i, line in enumerate(lines):
        item = (line.get("item") or "").strip()
        part = (line.get("part_type") or "").strip()
        try:
            amount = int(line.get("amount_inr"))
        except (TypeError, ValueError):
            return err(f"Line {i + 1}: amount_inr must be a whole number of rupees.")
        if not item:
            return err(f"Line {i + 1}: name the part (e.g. 'Front bumper').")
        if part not in rules.PART_TYPES:
            return err(f"Line {i + 1}: part_type must be one of: " + ", ".join(rules.PART_TYPES))
        if amount <= 0:
            return err(f"Line {i + 1}: amount must be more than zero.")
        cleaned.append({"item": item, "part_type": part, "amount_inr": amount})
    with db.connect(write=True) as conn:
        garage, gerr = _garage_identity(conn, garage_id)
        if gerr:
            return gerr
        row = conn.execute("SELECT * FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        req = json.loads(row["garage_request"]) if row["garage_request"] else {}
        if req.get("garage_id") != garage["garage_id"]:
            # Same wording as a nonexistent job: one less oracle for a
            # curious workshop to probe other garages' cars with.
            return err("No such job in your queue.", 404, "not_found")
        if row["status"] != "GARAGE_ESTIMATE_PENDING":
            return err(f"This claim isn't waiting for an estimate — it's {row['status']}.",
                       409, "conflict")
        if req.get("estimate"):
            return err("An estimate was already submitted for this claim.",
                       409, "conflict")

        # Part A again, this time on the garage's verified numbers.
        policy = conn.execute("SELECT * FROM policies WHERE policy_no = ?",
                              (row["policy_no"],)).fetchone()
        prior = prior_approved_count(conn, row["policy_no"], claim_id,
                                     policy["start_date"], policy["end_date"])
        breakdown = compute_payout(dict(policy), row["claim_type"],
                                   row["incident_date"], cleaned, prior)
        breakdown["source"] = "garage_estimate"
        total = sum(l["amount_inr"] for l in cleaned)

        req["estimate"] = cleaned
        req["note"] = note or req.get("note") or ""
        req["submitted_at"] = now_str()
        req["total_inr"] = total
        conn.execute(
            """UPDATE claims SET garage_request = ?, payout_breakdown = ?,
                      estimated_payable_inr = ?, status = 'MANUAL_REVIEW',
                      status_updated_at = ? WHERE claim_id = ?""",
            (json.dumps(req), json.dumps(breakdown),
             breakdown["estimated_payable_inr"], now_str(), claim_id))
        lines_txt = "; ".join(f"{l['item']} ({l['part_type']}) Rs {l['amount_inr']:,}"
                              for l in cleaned)
        add_event(conn, claim_id, "garage", "GARAGE_ESTIMATE_RECEIVED",
                  f"{garage['name']} verified estimate: {lines_txt}. Total Rs {total:,}."
                  + (f" Note: {note}" if note else ""),
                  "The garage shared a detailed repair estimate — our team is "
                  "finalising your payout and deductibles.")
        # Officer's fraud tripwire: the garage's real quote vs what the
        # customer claimed. >20% apart is worth a look before approval.
        customer_total = estimate_total(json.loads(row["estimate"]))
        if customer_total > 0 and abs(total - customer_total) > 0.2 * customer_total:
            pct = round(abs(total - customer_total) / customer_total * 100)
            add_event(conn, claim_id, "engine", "REVIEW_FLAG",
                      f"Garage estimate (Rs {total:,}) differs from the customer's "
                      f"estimate (Rs {customer_total:,}) by ~{pct}% — verify the "
                      f"scope of repairs before approving.", "")
        add_notification(conn, claim_id, "GARAGE_ESTIMATE", to_role="ops")
    return {"ok": True, "claim_id": claim_id, "total_inr": total,
                    "estimated_payable_inr": breakdown["estimated_payable_inr"],
                    "status": "MANUAL_REVIEW"}


# ---------------------------------------------------------------- L3 agents
# Two assistants over the deterministic engine: a customer-facing filing
# assistant and an officer-facing reviewer copilot. Design contract
# (DECISION_LOG 16:10): the LLM never touches the DB and never applies a
# decision — server code gathers facts, clamps every LLM value against
# rules.py, and all writes go through the same guarded paths as humans.
# No GEMINI_API_KEY configured is a NORMAL state: the chat/copilot
# answer 503 with a clear message and the L2 product is untouched.


@app.post("/api/agent/filing/chat", responses={200: {"model": schemas.FilingTurn}})
def agent_filing_chat(body: JsonBody = None):
    body = body or {}
    text = (body.get("text") or "").strip()
    if not text:
        return err("Tell me what happened — I need a few words to work with.")
    if not agent_llm.available():
        return err("The AI assistant isn't set up on this deployment (no GEMINI_API_KEY "
                   "in claimdesk/.env). The normal wizard still files exactly the same way.",
                   503, "llm_not_configured")
    with db.connect() as conn:
        draft, _ = filing.clamp_draft(body.get("draft"), conn)
        garages = [dict(g) for g in conn.execute(
            """SELECT garage_id, name, city, network FROM garages
               WHERE network = 1 ORDER BY city, name""")]
        try:
            new_draft, reply = filing.chat(text, draft, today_str(), agent_llm, garages)
        except agent_llm.AgentError as e:
            return err(f"The AI assistant couldn't answer just now: {e}", 502, "llm_error")
        draft, problems = filing.clamp_draft(new_draft, conn)
        # The deterministic voice wins the conversation: if validation
        # rejected a detail (unknown policy, unknown workshop), the LLM's
        # thanks/acknowledgement is discarded — the customer hears the
        # correction, never praise for a detail that failed verification.
        if problems:
            reply = " ".join(problems)
        options = [dict(g) for g in conn.execute(
            """SELECT garage_id, name, city, network FROM garages
               WHERE network = 1 ORDER BY city, name LIMIT 12""")]
    return {
        "draft": draft,
        "reply": reply,
        "problems": problems,
        "missing": filing.missing_fields(draft),
        "ready": filing.ready_to_file(draft),
        "garage_options": options,
    }


# Mechanical corrections without an LLM call: the UI's quick chips
# (garage picker, claim type) set fields directly and get a deterministic
# reply — fast, free, and honest about what's still missing.
FIELD_LABELS = {"policy_no": "the policy number", "claim_type": "the type of loss",
                "incident_date": "when it happened", "garage_id": "the workshop"}


@app.post("/api/agent/filing/set", responses={200: {"model": schemas.FilingTurn}})
def agent_filing_set(body: JsonBody = None):
    body = body or {}
    with db.connect() as conn:
        draft, problems = filing.merge_patch(body.get("draft"), body.get("patch"), conn)
        garages = [dict(g) for g in conn.execute(
            """SELECT garage_id, name, city, network FROM garages
               WHERE network = 1 ORDER BY city, name LIMIT 12""")]
        garage_name = None
        if draft.get("garage_id"):
            row = conn.execute("SELECT name FROM garages WHERE garage_id = ?",
                               (draft["garage_id"],)).fetchone()
            garage_name = row["name"] if row else None
    missing = filing.missing_fields(draft)
    bits = []
    patch = body.get("patch") or {}
    if patch.get("garage_id") and garage_name:
        bits.append(f"Workshop set to {garage_name}.")
    if patch.get("claim_type"):
        bits.append(f"Claim type: {draft['claim_type']}.")
    if missing:
        bits.append("Still needed: " + ", ".join(FIELD_LABELS[m] for m in missing) + ".")
    else:
        bits.append("That's everything I need — ready to file when you are.")
    return {
        "draft": draft,
        "reply": " ".join(bits),
        "problems": problems,
        "missing": missing,
        "ready": filing.ready_to_file(draft),
        "garage_options": garages,
    }


@app.post("/api/agent/filing/submit", status_code=201, response_model=FiledClaim)
def agent_filing_submit(body: JsonBody = None):
    """Files the chat draft through the SAME core as POST /api/claims —
    identical validation, identical triage, identical audit trail.
    Works without an LLM key: a completed draft is just a claim."""
    body = body or {}
    with db.connect() as conn:
        draft, problems = filing.clamp_draft(body.get("draft"), conn)
        missing = filing.missing_fields(draft)
    if missing:
        return err("Not enough to file yet — still needed: "
                   + ", ".join(FIELD_LABELS[m] for m in missing) + ".",
                   400, "draft_incomplete")
    if problems and not draft.get("policy_no"):
        return err(problems[0], 400, "draft_incomplete")
    decl = draft["declarations"]
    claim_body = {
        "policy_no": draft["policy_no"],
        "claim_type": draft["claim_type"],
        "incident_date": draft["incident_date"],
        "garage_id": draft["garage_id"],
        "description": draft.get("description") or "Filed via the ClaimDesk assistant.",
        # Unstated declarations file as the everyday-honest default —
        # licensed, no alcohol, private use — mirroring the wizard, where
        # the customer ticks exactly these. A customer who never mentioned
        # a licence problem must not be filed into an R2 exclusion; if
        # they SAY otherwise, the assistant records it and R2 fires.
        "declarations": {
            "driver_had_valid_licence": decl.get("driver_had_valid_licence") is not False,
            "alcohol_involved": decl.get("alcohol_involved") is True,
            "commercial_use": decl.get("commercial_use") is True,
            "cause": decl.get("cause") or "other",
        },
        "documents_submitted": draft.get("documents_submitted") or [],
        "estimate": draft.get("estimate") or [],
        "via": "agent",
    }
    return _file_claim_core(claim_body)


@app.get("/api/agent/copilot/{claim_id}/brief", responses={200: {"model": schemas.CopilotBriefResult}})
def agent_copilot_brief(claim_id: str):
    """The case file, gathered by server code from the system of record.
    Deliberately LLM-free: it works with no key and is useful on its own."""
    with db.connect() as conn:
        brief = copilot.build_brief(conn, claim_id)
    if brief is None:
        return err(f"No claim with id {claim_id}.", 404, "not_found")
    return {"claim_id": claim_id, "brief": brief,
                    "llm_available": agent_llm.available()}


@app.post("/api/agent/copilot/{claim_id}/recommend", responses={200: {"model": schemas.RecommendationResult}})
def agent_copilot_recommend(claim_id: str):
    if not agent_llm.available():
        return err("The copilot isn't set up on this deployment (no GEMINI_API_KEY "
                   "in claimdesk/.env). The case brief still works.",
                   503, "llm_not_configured")
    with db.connect() as conn:
        brief = copilot.build_brief(conn, claim_id)
        if brief is None:
            return err(f"No claim with id {claim_id}.", 404, "not_found")
        allowed = brief["allowed_next_statuses"]
        if not allowed:
            return err(f"{claim_id} is {brief['claim']['status']} — terminal. "
                       "There's nothing left to recommend.", 409, "conflict")
        prompt = ("CASE FILE (JSON, authoritative):\n"
                  + json.dumps(brief, indent=1, default=str)[:14000]
                  + "\n\nWrite the recommendation for the officer now.")
        try:
            raw = agent_llm.generate_json(prompt, system=copilot.COPILOT_SYSTEM,
                                          temperature=0.2)
        except agent_llm.AgentError as e:
            return err(f"The copilot couldn't complete its review: {e}", 502, "llm_error")
        rec = copilot.clamp_recommendation(raw, allowed)
    if rec is None:
        return err("The copilot's answer wasn't a usable recommendation — "
                   "try again, or decide from the case brief.", 502, "llm_error")
    rec["generated_at"] = now_str()
    rec["model"] = agent_llm.model_name()
    return {"claim_id": claim_id, "recommendation": rec}


# ---------------------------------------------------------------- OpenAPI
# These handlers parse their JSON bodies by hand so their own validation
# and error wording stay authoritative (and the judges' fixtures behave
# exactly as before). The request shapes are still documented, so the
# portals' TypeScript types come from one generated schema.

REQUEST_DOCS = {
    ("/api/claims/{claim_id}", "patch"): schemas.StatusChange,
    ("/api/claims/{claim_id}/notes", "post"): schemas.NoteIn,
    ("/api/claims/{claim_id}/documents", "post"): schemas.DocumentsIn,
    ("/api/customer/claims/{claim_id}/confirmation", "post"): schemas.ConfirmationIn,
    ("/api/claims/{claim_id}/garage-request", "post"): schemas.GarageRequestIn,
    ("/api/garage/jobs/{claim_id}/estimate", "post"): schemas.GarageEstimateIn,
    ("/api/agent/filing/chat", "post"): schemas.FilingChatIn,
    ("/api/agent/filing/set", "post"): schemas.FilingSetIn,
    ("/api/agent/filing/submit", "post"): schemas.FilingSubmitIn,
}


def documented_openapi():
    if app.openapi_schema:
        return app.openapi_schema
    spec = FastAPI.openapi(app)
    _, defs = models_json_schema(
        [(model, "validation") for model in REQUEST_DOCS.values()],
        ref_template="#/components/schemas/{model}")
    components = spec.setdefault("components", {}).setdefault("schemas", {})
    for name, schema in defs.get("$defs", {}).items():
        components.setdefault(name, schema)
    for (path, method), model in REQUEST_DOCS.items():
        op = spec["paths"][path][method]
        op["requestBody"] = {
            "required": True,
            "content": {"application/json": {
                "schema": {"$ref": f"#/components/schemas/{model.__name__}"}}},
        }
    app.openapi_schema = spec
    return spec


app.openapi = documented_openapi


# ---------------------------------------------------------------- boot

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8000)
