# Product note: ClaimDesk (one page)

Name: Udit

## 1. Who I'm building for

**Neha, 34, Bengaluru** — just reversed her Baleno into a pole in a mall parking lot. It's 8 pm, she's stressed, on her phone. She doesn't know which documents a claim needs, what "IDV" means, or what she'll actually get paid. She wants one thing: *tell me what to do next, and tell me honestly what I'll get.*

**Ravi, ops claims handler** — it's 11 am and he's on claim #200 of the day. He doesn't want a "dashboard"; he wants a queue that tells him what to touch next, a claim page where everything is in arm's reach, and an audit trail he doesn't have to remember to write. He needs to trust — and spot-check — whatever the system decided on its own.

## 2. My bet

A typical claim form asks 20 questions and then goes silent. **ClaimDesk tells you three things the moment you file: what's estimated to happen, exactly which documents are missing, and what happens next** — in plain words, not insurance-speak. And every automated decision shows its work ("payout ₹6,750 ≤ ₹25,000 at a network garage → fast track"), so Ravi can trust the queue and Neha is never left chasing a phone call.

Where you see it: the filing wizard's 4 honest steps, the track view's pinned **"We need something from you"** box, and the ops queue's *doc-missing / estimate-pending* flags on every row.

## 3. My two screens

**Customer — track a claim** (the screen they'll return to five times a day):

```
┌──────────────────────────────────────────────┐
│ CL-0117 · accident claim      [MANUAL REVIEW]│
│ Maruti Baleno · KA-03-LM-4321                │
│                                              │
│ ┌─ We need something from you ─────────────┐ │
│ │ Please send: Repair estimate from garage │ │
│ └──────────────────────────────────────────┘ │
│ ┌─ What happens next ──────────────────────┐ │
│ │ A claims officer is reviewing it now.    │ │
│ └──────────────────────────────────────────┘ │
│  ● 11:57 Claim filed                         │
│  ● 11:59 Moved from SUBMITTED to REVIEW      │
│  ● 11:59 Update from the claims team         │
└──────────────────────────────────────────────┘
```
The single most important thing: **what's needed from you**, pinned at the top.

**Ops — the queue** (one table, scannable at #200 of the day):

```
┌─────────┬──────────┬───────┬───────────────┬──────────┬──────────┬─────┐
│ CL-0117 │ Neha     │ accid │ SUBMITTED     │ Silk Bd  │ ₹12,000  │ 0d  │
│ 1 doc missing      │       │               │ network  │          │     │
│ CL-0112 │ Arjun    │ glass │ DOCS_PENDING  │ Silk Bd  │ ₹12,500  │ 2d  │
│ 2 docs missing      │       │               │ network  │          │     │
└─────────┴──────────┴───────┴───────────────┴──────────┴──────────┴─────┘
```
The single most important thing: the **flag line under each claim** (docs missing, estimate pending) — it's why the row needs touching.

## 4. My assumptions

1. **Reject-recommended claims still list missing documents.** The playbook's pipeline runs the document check before triage; nothing says triage outcome suppresses it. (Will confirm against the practice expected outputs.)
2. **HIGH_VALUE uses the post-deduction payout** (after depreciation and the ₹1,000 deductible), not the gross estimate — B2 defines HIGH_VALUE in terms of "estimated payout".
3. **After a customer confirms an NCB advisory**, the claim re-triages from R7 onward with the customer's decision recorded in the audit trail.

## 5. Plan & cuts

Build L1 (both apps + backend + SQLite) end-to-end first, then L2 as a pure-code engine against the API contract (7/7 practice claims before any UI polish), then — only with PO go-ahead — L3 option 3B (ops reviewer copilot). Cuts if time runs short: no real email/SMS (outbox only), no file uploads (document *checklist* only), no auth (single-user demo).
