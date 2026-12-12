"""Shared claims vocabulary for ClaimDesk.

One source of truth for statuses, claim types and the B1 document matrix.
Level 1 uses it for validation and for "what's needed from you" in the
customer app. Level 2's engine will build directly on top of this file.
"""

# Canonical claim statuses. New claims enter as SUBMITTED in Level 1:
# triage is manual for now -- Level 2's rules engine (R1-R8) sets these
# automatically the moment a claim is filed.
STATUSES = [
    "SUBMITTED",
    "DOCS_PENDING",
    "MANUAL_REVIEW",
    "SENIOR_REVIEW",
    "GARAGE_ESTIMATE_PENDING",  # ops sent the car in for a verified estimate
    "CUSTOMER_CONFIRMATION_PENDING",
    "FAST_TRACK_APPROVED",
    "APPROVED",
    "REJECT_RECOMMENDED",
    "REJECTED",
    "SETTLED",
    "AUTO_CLOSED",
    "WITHDRAWN",   # customer chose to withdraw (e.g. after an NCB advisory)
]

# Allowed status transitions for human (ops) actions. The engine is not
# bound by this map at filing (it picks the first status); the SLA job's
# AUTO_CLOSED and the customer's WITHDRAWN are validated by their own
# preconditions. Terminals are terminal: refile instead of reopening.
TRANSITIONS = {
    "SUBMITTED":                     set(STATUSES) - {"SUBMITTED"},
    "DOCS_PENDING":                  {"MANUAL_REVIEW", "SENIOR_REVIEW", "FAST_TRACK_APPROVED",
                                      "CUSTOMER_CONFIRMATION_PENDING", "REJECT_RECOMMENDED",
                                      "AUTO_CLOSED"},
    "MANUAL_REVIEW":                 {"DOCS_PENDING", "SENIOR_REVIEW", "FAST_TRACK_APPROVED",
                                      "APPROVED", "CUSTOMER_CONFIRMATION_PENDING",
                                      "REJECT_RECOMMENDED", "REJECTED"},
    "SENIOR_REVIEW":                 {"MANUAL_REVIEW", "APPROVED", "CUSTOMER_CONFIRMATION_PENDING",
                                      "REJECT_RECOMMENDED", "REJECTED"},
    # GARAGE_ESTIMATE_PENDING is deliberately NOT reachable via a plain
    # status change: it is set only by POST .../garage-request, which
    # also stores the request payload the garage portal needs.
    "GARAGE_ESTIMATE_PENDING":       {"MANUAL_REVIEW", "SENIOR_REVIEW", "APPROVED",
                                      "REJECT_RECOMMENDED", "REJECTED"},
    "CUSTOMER_CONFIRMATION_PENDING": {"FAST_TRACK_APPROVED", "APPROVED", "MANUAL_REVIEW",
                                      "REJECT_RECOMMENDED", "REJECTED", "WITHDRAWN"},
    "FAST_TRACK_APPROVED":           {"APPROVED", "SETTLED", "MANUAL_REVIEW", "REJECTED"},
    "APPROVED":                      {"SETTLED", "MANUAL_REVIEW", "REJECTED"},
    "REJECT_RECOMMENDED":            {"REJECTED", "APPROVED", "MANUAL_REVIEW"},
    "REJECTED":                      set(),
    "SETTLED":                       set(),
    "AUTO_CLOSED":                   set(),
    "WITHDRAWN":                     set(),
}

# Statuses where the money is effectively confirmed (used by Level 2's
# zero-dep 2-claim limit; kept here so both levels share one definition).
APPROVED_LIKE = ("FAST_TRACK_APPROVED", "APPROVED", "SETTLED")

# Closed for good: no further actions (no status changes, no garage
# estimates). Everything else is fair game for the officer.
TERMINALS = ("REJECTED", "SETTLED", "AUTO_CLOSED", "WITHDRAWN")

CLAIM_TYPES = ["accident", "theft", "flood", "glass"]

PART_TYPES = [
    "plastic",
    "rubber",
    "fibreglass",
    "glass",
    "paint",
    "labour",
    "metal",
    "total",  # theft / total-loss lines
]

CAUSES = [
    "collision",
    "fire",
    "flood",
    "glass",
    "mechanical_breakdown",
    "wear_and_tear",
    "other",
]

# B1: documents required by claim type (order matters for display).
REQUIRED_DOCS = {
    "accident": ["RC", "DRIVING_LICENCE", "REPAIR_ESTIMATE", "PHOTOS"],
    "theft": ["RC", "DRIVING_LICENCE", "FIR", "BOTH_KEYS"],
    "flood": ["RC", "PHOTOS", "REPAIR_ESTIMATE"],
    "glass": ["RC", "PHOTOS", "REPAIR_ESTIMATE"],
}

# Every document code a customer can submit.
DOC_CODES = ["RC", "DRIVING_LICENCE", "REPAIR_ESTIMATE", "PHOTOS", "FIR", "BOTH_KEYS"]


def missing_documents(claim_type, submitted):
    """Which required documents are missing, in the playbook's order."""
    required = REQUIRED_DOCS.get(claim_type, [])
    have = set(submitted or [])
    return [doc for doc in required if doc not in have]
