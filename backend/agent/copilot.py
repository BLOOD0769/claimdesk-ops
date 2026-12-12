"""L3 reviewer copilot — investigate a claim, recommend a decision,
draft the customer message. A human approves, edits or rejects.

Layering:
- build_brief() is deterministic server code: it gathers the case file
  with the system's own data (claim, policy, flags, payout, history,
  prior claims on the policy). Works with NO LLM key — the brief alone
  is useful to the officer.
- recommend() asks the LLM for a recommendation but CLAMPS the answer:
  the suggested status must be one of the transitions rules.py actually
  allows from the current status, or it is discarded as invalid. The
  LLM never applies anything.
- Applying goes through the existing PATCH /api/claims/<id> — the same
  guarded, audited write path a human click uses. The copilot only
  prefills it. Rejection of a recommendation is documented as a note.
"""
import json

import rules


def build_brief(conn, claim_id):
    """The case file, gathered from the system of record. No LLM."""
    row = conn.execute(
        """SELECT c.*, p.holder_first_name, p.city AS policy_city, p.make_model,
                  p.reg_no, p.idv_inr, p.start_date, p.end_date, p.zero_dep_addon,
                  p.ncb_percent, p.base_od_premium_inr,
                  g.name AS garage_name, g.city AS garage_city, g.network AS garage_network
           FROM claims c
           JOIN policies p ON p.policy_no = c.policy_no
           JOIN garages g ON g.garage_id = c.garage_id
           WHERE c.claim_id = ?""", (claim_id,)).fetchone()
    if row is None:
        return None

    claim = {
        "claim_id": row["claim_id"], "policy_no": row["policy_no"],
        "claim_type": row["claim_type"], "incident_date": row["incident_date"],
        "reported_at": row["reported_at"], "garage_id": row["garage_id"],
        "description": row["description"],
        "declarations": json.loads(row["declarations"]),
        "documents_submitted": json.loads(row["documents_submitted"]),
        "estimate": json.loads(row["estimate"]),
        "status": row["status"], "flags": json.loads(row["flags"] or "[]"),
        "officer_reason": row["officer_reason"],
    }
    policy = {
        "holder": row["holder_first_name"], "city": row["policy_city"],
        "make_model": row["make_model"], "reg_no": row["reg_no"],
        "idv_inr": row["idv_inr"], "cover_start": row["start_date"],
        "cover_end": row["end_date"], "zero_dep_addon": bool(row["zero_dep_addon"]),
        "ncb_percent": row["ncb_percent"],
        "base_od_premium_inr": row["base_od_premium_inr"],
    }
    garage = {"garage_id": row["garage_id"], "name": row["garage_name"],
              "city": row["garage_city"], "network": bool(row["garage_network"])}
    events = [dict(e) for e in conn.execute(
        "SELECT at, actor, action, detail FROM claim_events WHERE claim_id = ? ORDER BY id",
        (claim_id,))]
    notes = [dict(n) for n in conn.execute(
        "SELECT at, author, text FROM notes WHERE claim_id = ? ORDER BY id", (claim_id,))]
    prior = [dict(p) for p in conn.execute(
        """SELECT claim_id, claim_type, incident_date, status, created_at
           FROM claims WHERE policy_no = ? AND claim_id != ? ORDER BY created_at""",
        (row["policy_no"], claim_id))]
    garage_request = json.loads(row["garage_request"]) if row["garage_request"] else None
    photo_row = conn.execute(
        "SELECT filename, content_type, size_bytes, uploaded_at FROM claim_photos WHERE claim_id = ?",
        (claim_id,)).fetchone()

    submitted = json.loads(row["documents_submitted"])
    return {
        "claim": claim,
        "policy": policy,
        "garage": garage,
        "customer_estimate_total_inr": sum(int(l.get("amount_inr", 0))
                                           for l in json.loads(row["estimate"])),
        "payout_breakdown": (json.loads(row["payout_breakdown"])
                             if row["payout_breakdown"] else None),
        "estimated_payable_inr": row["estimated_payable_inr"],
        "approved_amount_inr": row["approved_amount_inr"],
        "missing_documents": rules.missing_documents(claim["claim_type"], submitted),
        "garage_request": garage_request,
        "photo": dict(photo_row) if photo_row else None,
        "events": events,
        "internal_notes": notes,
        "prior_claims_on_policy": prior,
        # Hard guardrail handed to both the LLM and the UI:
        "allowed_next_statuses": sorted(rules.TRANSITIONS.get(claim["status"], set())),
    }


COPILOT_SYSTEM = """You are the copilot of a senior motor-claims officer at ClaimDesk.
You get ONE case file, gathered from the claims system (authoritative).
The engine (deterministic rules R1-R8) has already triaged this claim;
its reasoning is in the events trail. Your recommendation ASSISTS the
human — it never applies anything.

Write a recommendation:
- recommended_status: pick ONLY from allowed_next_statuses. If none fits
  the facts, still pick the closest allowed one and say why in risk_notes.
- reasons: 2-4 short bullets, each tied to concrete evidence in the file
  (flag names, dates, amounts, rule ids the engine logged, e.g. "R5
  DUPLICATE_SUSPECTED — two claims on this policy within 3 days").
- clause_references: the rule ids / policy terms you actually used
  (e.g. "R5", "R7", "M-7 policy-period", "zero-dep add-on"). Never cite
  a clause that isn't visible in the case file.
- customer_message: plain-language draft FOR the customer, <=110 words.
  No internal jargon, no status codes. Approvals may state the payout
  number from the file; rejections must be empathetic, name the policy
  exclusion in everyday words, and note a human made the final call.
- risk_notes: 0-2 short bullets — what a careful officer should
  double-check before deciding (e.g. "customer estimate has no lines;
  garage pricing is the only number we have").

Respond ONLY with valid JSON:
{"recommended_status": "...", "reasons": ["..."], "clause_references": ["..."],
 "customer_message": "...", "risk_notes": ["..."]}"""


def _clean_str_list(value, limit, max_len=300):
    if not isinstance(value, list):
        return []
    out = []
    for item in value[:limit]:
        if isinstance(item, str) and item.strip():
            out.append(item.strip()[:max_len])
    return out


def clamp_recommendation(raw, allowed):
    """The guardrail: the LLM's suggested status must be one the engine's
    transition map actually allows, or the recommendation is marked
    invalid and the UI falls back to the human's own judgement."""
    if not isinstance(raw, dict):
        return None
    status = raw.get("recommended_status")
    valid = status in allowed
    return {
        "recommended_status": status if valid else None,
        "status_allowed": bool(valid),
        "reasons": _clean_str_list(raw.get("reasons"), 4),
        "clause_references": _clean_str_list(raw.get("clause_references"), 6, 60),
        "customer_message": str(raw.get("customer_message") or "").strip()[:1200],
        "risk_notes": _clean_str_list(raw.get("risk_notes"), 2),
    }
