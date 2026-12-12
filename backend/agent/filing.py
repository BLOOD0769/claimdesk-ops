"""L3 filing assistant — free text -> structured claim -> filed via the
REAL contract endpoint.

Layering (the L2 story stays intact):
- The LLM only extracts and converses. Every value it produces passes
  through clamp_draft() against rules.py and the DB before anything is
  used — a hallucinated cause or policy number cannot survive.
- The actual filing goes through the SAME core as POST /api/claims
  (server._file_claim_core), so agent-filed claims are validated by the
  identical code the wizard and the judges' scorer hit.
- Missing-field logic is deterministic server code, not the LLM's
  opinion, so "what's still needed" is always truthful.
"""
import json

import rules


# The draft mirrors the POST /api/claims body exactly. Unknown/extra keys
# from the LLM are dropped here.
DRAFT_KEYS = ("policy_no", "claim_type", "incident_date", "garage_id",
              "description", "declarations", "documents_submitted", "estimate")

BOOL_DECL = ("driver_had_valid_licence", "alcohol_involved", "commercial_use")


def empty_draft():
    return {
        "policy_no": None, "claim_type": None, "incident_date": None,
        "garage_id": None, "description": "", "declarations": {},
        "documents_submitted": [], "estimate": [],
    }


def _norm_draft(raw):
    """Keep only known keys, coerce types, drop nothing user-visible yet."""
    draft = empty_draft()
    if not isinstance(raw, dict):
        return draft
    for key in DRAFT_KEYS:
        if key in raw:
            draft[key] = raw[key]
    decl = draft.get("declarations")
    if not isinstance(decl, dict):
        decl = {}
    clean_decl = {}
    for key in BOOL_DECL:
        val = decl.get(key)
        clean_decl[key] = val if isinstance(val, bool) else None
    cause = decl.get("cause")
    clean_decl["cause"] = cause if cause in rules.CAUSES else None
    draft["declarations"] = clean_decl
    if not isinstance(draft.get("description"), str):
        draft["description"] = ""
    docs = draft.get("documents_submitted")
    draft["documents_submitted"] = [d for d in docs if d in rules.DOC_CODES] \
        if isinstance(docs, list) else []
    est = draft.get("estimate")
    lines = []
    if isinstance(est, list):
        for line in est:
            if not isinstance(line, dict) or not str(line.get("item") or "").strip():
                continue
            try:
                amount = round(float(line.get("amount_inr")), 2)
            except (TypeError, ValueError):
                continue
            if amount < 0:
                continue
            part = line.get("part_type")
            lines.append({"item": str(line["item"]).strip()[:80],
                          "part_type": part if part in rules.PART_TYPES else "plastic",
                          "amount_inr": amount})
    draft["estimate"] = lines
    return draft


def clamp_draft(draft, conn):
    """Validate the LLM's draft against the real vocabulary and DB.
    Returns (clean_draft, problems) — problems are shown to the customer
    as honest corrections ("I couldn't find policy MP-9999")."""
    draft = _norm_draft(draft)
    problems = []

    policy_no = (draft.get("policy_no") or "")
    policy_no = str(policy_no).strip().upper() or None
    if policy_no:
        row = conn.execute("SELECT policy_no FROM policies WHERE UPPER(policy_no) = ?",
                           (policy_no,)).fetchone()
        if row is None:
            problems.append(f"I couldn't find policy {policy_no} — can you double-check the number?")
            policy_no = None
    draft["policy_no"] = policy_no

    if draft.get("claim_type") not in rules.CLAIM_TYPES:
        draft["claim_type"] = None

    date = draft.get("incident_date")
    date = str(date or "").strip()[:10] or None
    draft["incident_date"] = date

    garage_id = (draft.get("garage_id") or "")
    garage_id = str(garage_id).strip().upper() or None
    if garage_id:
        row = conn.execute("SELECT garage_id FROM garages WHERE garage_id = ?",
                           (garage_id,)).fetchone()
        if row is None:
            problems.append(f"Workshop {garage_id} isn't in our network list — pick one of the options below.")
            garage_id = None
    draft["garage_id"] = garage_id
    return draft, problems


def missing_fields(draft):
    """Deterministic 'what's still needed' — the source of truth for the
    reply's questions and for whether the File button may show."""
    missing = []
    if not draft.get("policy_no"):
        missing.append("policy_no")
    if not draft.get("claim_type"):
        missing.append("claim_type")
    if not draft.get("incident_date"):
        missing.append("incident_date")
    if not draft.get("garage_id"):
        missing.append("garage_id")
    return missing


def ready_to_file(draft):
    return not missing_fields(draft)


def merge_patch(draft, patch, conn):
    """Deterministic field set (UI chips: garage/type pickers) — no LLM
    call needed for mechanical corrections."""
    draft = _norm_draft({**draft, **(patch or {})})
    return clamp_draft(draft, conn)


FILING_SYSTEM = """You are ClaimDesk's filing assistant for car-insurance claims.
TODAY is {today}. The customer describes what happened in their own words.

NETWORK WORKSHOPS (map a mentioned name/city to its garage_id exactly;
if the customer's workshop is not in this list, do NOT invent an id —
set garage_id to null and say they can pick any network workshop):
{garages}

Your job in this one turn:
1. Merge anything new the customer said into the DRAFT below (their words
   for `description`; structured values for the rest).
2. Reply in <=80 words, warm and plain: confirm what you captured, then
   ask for the 1-2 most important missing things. Never invent facts the
   customer didn't say. Never promise an approval, amount or timeline —
   review happens after filing.

DRAFT (JSON, may be partial — merge, don't drop existing values):
{draft}

Vocabulary you must use exactly:
- claim_type: accident | theft | flood | glass
- declarations.cause: collision | fire | flood | glass | mechanical_breakdown | wear_and_tear | other
- declarations booleans (only set true/false when the customer says so, else keep null):
  driver_had_valid_licence, alcohol_involved, commercial_use
- documents_submitted codes: RC, DRIVING_LICENCE, REPAIR_ESTIMATE, PHOTOS, FIR, BOTH_KEYS
  (mark a document ONLY if the customer says they have/can send it)
- estimate lines: {{"item": "...", "part_type": "plastic|rubber|fibreglass|glass|paint|labour|metal|total", "amount_inr": number}}
- incident_date: ISO yyyy-mm-dd — resolve "yesterday / last night / on the 5th" against TODAY
- policy_no: UPPERCASE, only when the customer states it
- garage_id: use the WORKSHOP LIST above when the customer names one

Respond ONLY with valid JSON: {{"draft": {{...updated draft...}}, "reply": "your message"}}"""


def chat(text, draft, today, llm, garages):
    """One conversational turn: LLM merges + replies, server clamps."""
    roster = "\n".join(f"- {g['garage_id']}: {g['name']} ({g['city']})"
                       for g in (garages or [])) or "- (none loaded)"
    prompt = (FILING_SYSTEM.format(today=today, garages=roster,
                                   draft=json.dumps(draft, indent=1))
              + f"\n\nCustomer's new message:\n\"\"\"\n{text.strip()[:2000]}\n\"\"\"")
    out = llm.generate_json(prompt, temperature=0.3)
    new_draft = out.get("draft") if isinstance(out.get("draft"), dict) else {}
    reply = str(out.get("reply") or "").strip()
    if not reply:
        reply = "Got it. What else can you tell me about what happened?"
    return new_draft, reply


def filed_reply_text(resp):
    """Deterministic post-filing message — real numbers from the real
    response, no LLM anywhere near the facts."""
    docs = resp.get("missing_documents") or []
    doc_line = ""
    if docs:
        doc_line = (" Documents still needed: "
                    + ", ".join(DOC_LABELS_AGENT.get(d, d) for d in docs) + ".")
    return (f"Filed! Your claim ID is {resp['claim_id']} — status {resp['status']}."
            + doc_line
            + " You can track it anytime under Track a claim with your policy number.")


DOC_LABELS_AGENT = {
    "RC": "registration certificate (RC)",
    "DRIVING_LICENCE": "driving licence",
    "REPAIR_ESTIMATE": "repair estimate",
    "PHOTOS": "photos of the damage",
    "FIR": "FIR copy",
    "BOTH_KEYS": "both car keys",
}
