# ClaimDesk 🚗

The claims experience for car insurance — from first click to automation. Three React portals (customer, ops, workshop) on one FastAPI backend and one SQLite database.

## Run it

You need Python 3.10+ and Node 20+ (tested with Python 3.12 and Node 26). From the repo root:

```bash
# one-time setup
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt     # macOS/Linux: .venv/bin/python
npm --prefix web install
npm --prefix web run build                                  # builds web/dist/{customer,ops,garage}

# run everything
.venv/Scripts/python run.py
```

`run.py` serves the API and the three built portals:

| Part | What it is | Runs on |
|---|---|---|
| Customer portal | Policyholder files a claim (phone-first wizard or assistant) and tracks it | http://localhost:3000 |
| Ops portal | Claims command center: prioritised queue, split-pane review, decisions | http://localhost:3001 |
| Workshop portal | Partner garage prices the repair on a phone at the workshop | http://localhost:3002 |
| Backend API + DB | FastAPI + Uvicorn + SQLite, shared by all portals and `check_practice.py` | http://localhost:8000 |

If `web/dist` is missing, `run.py` says so and starts the API alone. Open [interactive API docs](http://localhost:8000/docs) or the [OpenAPI schema](http://localhost:8000/openapi.json).

The database file (`claimdesk.db`) is created and seeded from `data/seed_claims.json` on first run. Data survives restarts; `POST /api/admin/reset` puts it back to exactly the seed data. For a fuller ops queue (one claim per triage rule) run `python seed_demo.py` after a reset.

> Try it: file a claim as **Neha** — policy `MP-1006`, registration `KA-03-LM-4321` — at Silk Board Motors. In ops, search for the new claim and send it to that workshop; in the workshop portal pick *Silk Board Motors*, price the repair and send it; approve it in ops; then press Refresh on the customer's tracker to see the approved payout.

### Develop (hot reload)

```bash
.venv/Scripts/python run.py --api        # API only, on :8000
npm --prefix web run dev                 # Vite dev servers on :3000 / :3001 / :3002
npm --prefix web run dev -- ops          # or just one portal
```

The portals call `http://localhost:8000` by default; set `VITE_API_BASE` to point them elsewhere.

### Demo access model

This is a demo with synthetic data, so the two staff portals are **open by design**: anyone who can reach `:3001` acts as a claims officer, and anyone who can reach `:3002` picks a workshop from a list (no sign-in) — the `X-Garage-Id` header then scopes the workshop to its own jobs and damage photos only, never payout, IDV or premium data, and never licence/RC photos. Customers get no account: every customer read and write needs the **claim ID and the policy number** together. Internal notes never reach the customer view. A real deployment would put staff SSO in front of `:3001`/`:3002`.

## Architecture

```mermaid
graph LR
    subgraph web/ [web/ — one React + TypeScript + Vite workspace]
        C[Customer portal<br/>:3000]
        O[Ops portal<br/>:3001]
        G[Workshop portal<br/>:3002]
        S[src/shared<br/>API client · generated types<br/>claim-state language · UI kit]
    end
    subgraph Backend
        A[FastAPI and Uvicorn<br/>:8000]
        D[(SQLite<br/>claimdesk.db)]
        E[Rules and claims engine<br/>rules.py and engine/]
    end
    J[Judges' check_practice.py] --> A
    C & O & G --- S
    S -- JSON/HTTP --> A
    A --> D
    A -.-> E
```

- Each portal is its own Vite entry point (`web/src/{customer,ops,garage}`) with its own layout and density, sharing `web/src/shared`: the typed API client, claim-status language (one map of statuses to customer words, ops words, tone and icon), the customer journey logic (next action, payout state, stages) and form/status components.
- **Types come from the API.** `npm --prefix web run gen:api` dumps FastAPI's OpenAPI document and generates `web/src/shared/api/schema.d.ts`; `npm test` fails if it is stale. Response models in `backend/schemas.py` document every route without filtering responses, and `api_schema_check.py` validates live responses against them.
- **Ops attention is computed server-side** (`backend/attention.py`): each queue row and detail carries who owns the next move, the reasons (SLA breach, flags, docs missing, workshop estimate in, unpriced…), hours waiting with the SLA clock, the rule that produced the triage decision, the payout source and the allowed next statuses.
- **One database.** SQLite via Python's stdlib `sqlite3`, WAL mode, file-backed — restart-safe, reset-able.
- **One append-only `claim_events` table** powers both the customer timeline and the ops audit trail, so the two views can never disagree.

## API documentation

Base URL: `http://localhost:8000`

### Contract endpoints (used by `check_practice.py`)

#### `POST /api/admin/reset`
Resets the database to exactly the seed data (13 claims from `seed_claims.json`).
- **Request body:** `{}`
- **Response:** `{"ok": true}`
- **Example:** `curl -X POST http://localhost:8000/api/admin/reset`

#### `POST /api/claims`
Files a new claim — body is one claim object, same shape as `data/practice_claims.json` — and runs the engine. The **`estimate` array is optional**: integrations and test suites may file priced claims (the example below does), but ClaimDesk's own customer wizard and chat assistant file with `estimate: []` — **customers describe, the workshop prices.** An unpriced claim can't be auto-approved at ₹0 — triage routes it to `MANUAL_REVIEW` (R8: *"no repair prices on the claim yet"*) so the officer sends it to a workshop, whose verified estimate re-prices the claim.

- **Request body:**
```json
{
  "claim_id": "PC-1",
  "policy_no": "MP-1006",
  "claim_type": "accident",
  "incident_date": "2026-12-01",
  "reported_at": "2026-12-01T20:00:00",
  "garage_id": "G-01",
  "description": "Reversed into a pole; rear bumper cracked.",
  "declarations": {
    "driver_had_valid_licence": true,
    "alcohol_involved": false,
    "commercial_use": false,
    "cause": "collision"
  },
  "documents_submitted": ["RC", "DRIVING_LICENCE", "REPAIR_ESTIMATE", "PHOTOS"],
  "estimate": [
    {"item": "Rear bumper", "part_type": "plastic", "amount_inr": 7000},
    {"item": "Paint", "part_type": "paint", "amount_inr": 3000},
    {"item": "Labour", "part_type": "labour", "amount_inr": 2000}
  ]
}
```
`claim_id` is optional (server continues the seed sequence: CL-0117, CL-0118, …). `reported_at` defaults to now. Validation errors return `400` with `{"error": {"code", "message"}}`; unknown policy/garage → `404`; duplicate claim id → `409`.
- **Response shape (HTTP 201).** Status, flags and estimated payout come from the rules engine.
```json
{
  "claim_id": "PC-1",
  "status": "SUBMITTED",
  "flags": [],
  "estimated_payable_inr": 0,
  "missing_documents": [],
  "notifications": ["ACK"]
}
```

#### `POST /api/admin/run-sla`
Runs the SLA job as of a given `now`. Applies S1–S3: reminders for docs-pending claims (72h cadence, max 3), auto-close after 3 reminders + 15 days, breach alerts for reviews older than 48h (one per status episode, including `CUSTOMER_CONFIRMATION_PENDING` so a customer who never answers still gets followed up). Deterministic — the same `now` always produces the same actions; the job also runs in the API process every 6 hours. Set `CLAIMDESK_SLA_INTERVAL` in hours or use `0` to disable the schedule. Run a single API worker with the demo scheduler enabled.
- **Request body:** `{"now": "2026-12-12T18:00:00"}`
- **Response:** `{"actions": [{"claim_id": "CL-0111", "action": "REMINDER_SENT"}]}`

#### `POST /api/customer/claims/<id>/confirmation`
Resolves an NCB advisory (R6): the payout is smaller than the no-claim bonus the customer would lose, so *they* decide. Body: `{"policy_no": "...", "decision": "proceed" | "withdraw"}`. `proceed` resumes triage at R7/R8; `withdraw` closes the claim as `WITHDRAWN` with the no-claim bonus intact. Two-factor (claim ID + policy number) like every customer endpoint. Ops can also move a CCP claim manually (see transitions).

#### `POST /api/claims/<id>/garage-request` (ops)
Sends any **active** claim (not closed, not already waiting on an estimate) to a workshop for an itemised, at-market estimate — including claims the engine auto-decided, since those already carry a priced estimate. This is also the standard next step for **unpriced claims** (everything filed from the customer wizard): the officer routes the car to a workshop and the verified estimate re-prices it. The claim moves to `GARAGE_ESTIMATE_PENDING` and appears in that garage's portal. Closed claims (`REJECTED`, `SETTLED`, `AUTO_CLOSED`, `WITHDRAWN`) are refused.

#### `POST /api/claims/<id>/photo` · `GET /api/claims/<id>/photo?kind=`
Customer attaches photos (optional but nudged). **Kinds:** `damage` (default — goes to the officer *and* the workshop for repair evaluation), plus `driving_licence` and `rc` — identity documents for the **officer's verification only**. Upload body is the raw image bytes; the server validates by **magic bytes** (JPEG/PNG/WebP/GIF only — a renamed script is refused with 400) and caps size at 5 MB (413). One photo per kind, stored in SQLite with the claim; re-uploading replaces. The GET serves the bytes back: ops reads any kind (open surface); the scoped workshop (`X-Garage-Id` must match the claim's garage) may only read `kind=damage` — a workshop asking for a licence/RC photo gets the same uniform 404 as a missing photo, so a probing garage can't tell whether one exists. `PHOTO_ADDED` lands in the audit trail per upload.

#### `GET /api/garage/jobs` · `POST /api/garage/jobs/<id>/estimate` (garage)
The workshop's worklist and estimate submission. Header `X-Garage-Id` scopes the view — a workshop only ever sees its own jobs, and sees car + damage + the customer's estimate when it has one (usually empty — the workshop's verified numbers are the source of truth), never payout/IDV/premium data. The estimate is itemised (`{"lines": [{"item", "part_type", "amount_inr"}], "note"}`); the engine re-runs Part A (depreciation, zero-dep, deductible) on these verified numbers, the claim returns to MANUAL_REVIEW, and a `REVIEW_FLAG` fires if the verified total differs from the customer's estimate by more than 20%.

#### Authentication (demo mode)
Both staff portals are **open by design** in this demo — anyone can click through
the officer's and the workshop's workflows, which is the point of the demo. The
garage portal has a workshop picker instead of a sign-in: the `X-Garage-Id`
header scopes what it sees, so workshop G-01 only ever sees the cars sent to
G-01. Two-factor claim tracking (`claim ID + policy number`) still protects
every customer view and document upload.

#### Status transitions
Human status changes follow an allowed-transition map (`rules.TRANSITIONS`): e.g. `REJECT_RECOMMENDED` can go to `REJECTED`, `APPROVED` or `MANUAL_REVIEW`; terminal states (`REJECTED`, `SETTLED`, `AUTO_CLOSED`, `WITHDRAWN`) accept no further changes. Invalid moves get `409 invalid_transition`. Approving a claim overrides the engine's ₹0 (a human decision is the money): `approved_amount_inr` is set from the engine's stored breakdown.

### App endpoints

| Method & path | What it does |
|---|---|
| `GET /api/health` | Liveness + claim count. |
| `GET /api/meta` | Statuses, claim types, part types, causes, doc codes, required-document matrix. |
| `GET /api/policies?policy_no=MP-1006&reg_no=KA-03-LM-4321` | Identify a policy for filing (both fields must match). |
| `GET /api/garages` | All garages with their `network` (cashless) flag. |
| `GET /api/claims?status=&type=&q=&sort=` | Queue. Filters: status, type, free-text `q` (claim id / policy / holder / reg no). Sorts: `newest` (default), `oldest`, `waiting` (longest-waiting first), `updated`. Each row adds `attention` (owner, level, headline, reasons, waiting hours, SLA clock, next step), `triage` (rule + reason) and `payout_source`. |
| `GET /api/claims/<claim_id>` | Full detail: claim + policy + vehicle + garage + required/missing docs + estimate total + events + notes, plus `attention`, `triage`, `payout_source` and `allowed_next_statuses`. |
| `GET /api/claims/<claim_id>/timeline` | Customer-facing status + event list. |
| `PATCH /api/claims/<claim_id>` | Ops status change. Body: `{"status": "APPROVED", "reason": "optional customer-visible reason", "actor": "ops"}`. Records an audit event and `status_updated_at`. |
| `POST /api/claims/<claim_id>/notes` | Ops internal note. Body: `{"text": "...", "author": "Ops team"}`. Audit-logged. |
| `POST /api/claims/<claim_id>/documents` | Customer adds documents. Body: `{"documents": ["FIR"], "policy_no": "MP-1006"}`. Returns the new missing list. |

All timestamps are IST with no timezone suffix. Incident dates and caller-supplied report dates are validated against the dataset date. When no report date is supplied, the server combines the dataset date with the current IST time. Audit events use the real IST clock. An explicit `now` makes SLA runs reproducible.

## Security posture (guest-facing endpoints)

- **Two-factor tracking.** Claim IDs run in sequence, so the customer view requires the claim ID *and* the policy number it was filed under: `GET /api/customer/claims/CL-0117?policy_no=MP-1006`. Wrong policy and unknown claim return the **same 404 wording** — an outsider can't tell which part failed. The document-upload endpoint enforces the same pair.
- **Filing verifies what it can.** `POST /api/claims` accepts an optional `reg_no` (the contract fixtures don't carry one) — when present it must match the policy, and a mismatch answers exactly like an unknown policy. `reported_at` is honoured (fixtures are backdated on purpose) but format-validated and never allowed in the future; our own app never sends it, so reports can't be backdated from outside.
- **The customer view is an allowlist.** `GET /api/customer/claims/<id>` returns 8 field groups (status + basics, policy identity, garage, documents, timeline, payout estimate + breakdown, officer reason) and structurally cannot return notes, ops reasoning beyond the customer-facing reason, or premium/NCB/IDV bookkeeping.

## Level 3 option chosen

**Both agents, on one design contract** (built after PO go-ahead): **the LLM never touches the database and never applies a decision.** Server code gathers facts, clamps every LLM value against `rules.py` and the DB, and every write goes through the same guarded path a human click uses. No `GEMINI_API_KEY` configured is a normal state — the agents answer 503, the assistant offers "Continue in the form" (carrying over what was typed), the copilot says it is offline (the case brief still works, it needs no model) and everything above keeps working. The Playwright suite runs the API with `GEMINI_API_KEY=""` to prove it.

- **Claim-filing assistant** (customer portal → "Describe it"). The customer describes what happened in their own words ("last night someone hit my car's rear bumper in the parking lot, policy MP-1006"). The LLM extracts a structured draft and converses; the server **clamps** the draft (policy numbers and garages verified against the DB, the workshop roster is injected into the prompt so names map to ids, dates like "last night" resolved against the demo clock) and files through the **same core as `POST /api/claims`** — identical validation, triage and audit trail. What's still missing is computed deterministically, never by the LLM. Quick-fix chips (claim type, workshop) bypass the LLM entirely.
- **Claims reviewer copilot** (ops case pane → Copilot). "Case brief" gathers the case file from the system of record with no LLM at all (claim, policy, flags, payout + its source, event trail, internal notes, prior claims on the policy, damage photo, **allowed next statuses**). "Ask for a recommendation" sends that brief to the LLM and **clamps the recommendation**: the suggested status must be one of the transitions `rules.py` allows from the current status, or it is withheld. The officer gets reasons with clause references, risk notes, and a drafted customer message; **"Load into Decide" only prefills the status and reason** — the officer still presses "Move to …", and "Reject & note it" records the dismissal on the claim.

Endpoints: `POST /api/agent/filing/chat|set|submit`, `GET /api/agent/copilot/<id>/brief`, `POST /api/agent/copilot/<id>/recommend`. Key goes in `claimdesk/.env` (`GEMINI_API_KEY=...`, gitignored) — plain HTTPS to Gemini, no SDK, no new pip installs.

## What's done, what isn't

- [x] React migration — the three vanilla-JS portals were replaced by one React + TypeScript + Vite workspace (`web/`); the old `customer-app/`, `ops-app/`, `garage-app/` folders are gone. Same routes, claim IDs, response fields and business rules.
- [x] Level 1 — portals + backend on their own ports; file → queue → act → track loop verified end-to-end; data survives restart; reset restores seed; this README runs it in 2 commands.
- [x] Level 2 — the automation engine (`backend/engine/`, zero LLM): B1 document matrix, Part A payout (depreciation by part type & completed-month car age, zero-dep add-on with its 2-claim limit, ₹1,000 deductible, IDV cap, theft = IDV − 1000), B2 flags (early claim, late intimation, suspected duplicate, total-loss candidate, high value, zero-dep exhausted), B3 triage R1–R8 first-match-wins including the NCB advisory (R6: when the payout is less than the no-claim bonus at stake, the *customer* decides), B4 notifications to an outbox (rejections are **never** auto-sent), B5 SLA job (reminders → auto-close → breach alerts) running on a schedule *and* on demand with a given `now`. Verified: `python check_practice.py http://localhost:8000` → **7/7**, run-sla → exactly the 3 expected actions, plus `engine_check.py` (26/26 against hand-computed oracle) and `privacy_check.py` (36/36).
- [x] Level 3 — both agents (filing assistant + reviewer copilot) with the LLM clamped by deterministic code at every step; keyless fallback verified. See "Level 3 option chosen" above.

## How the engine decides (the 60-second tour)

```
file claim
   │
   ├─ B1  required docs by claim type → missing_documents (always computed)
   ├─ A   payout: per-line depreciation (plastic/rubber 50%, fibreglass 30%,
   │      paint 25%, glass 0%, metal by car age 0–40%), zero-dep skips it all
   │      for the first 2 approved claims, then −₹1,000 deductible, capped at IDV
   ├─ B2  flags: EARLY_CLAIM · LATE_INTIMATION · DUPLICATE_SUSPECTED ·
   │      TOTAL_LOSS_CANDIDATE · HIGH_VALUE · ZERO_DEP_EXHAUSTED
   ├─ B3  triage, first match wins:
   │      R1 policy inactive → REJECT_RECOMMENDED
   │      R2 exclusion (no licence / alcohol / commercial / breakdown / wear)
   │      R3 docs missing → DOCS_PENDING
   │      R4 theft / total loss / high value → SENIOR_REVIEW
   │      R5 early / late / duplicate → MANUAL_REVIEW
   │      R6 payout < NCB at stake → CUSTOMER_CONFIRMATION_PENDING (+NCB_ADVISORY)
   │      R7 ≤ ₹25,000 at network garage → FAST_TRACK_APPROVED
   │      R8 otherwise → MANUAL_REVIEW (unpriced claims land here too:
   │      customers don't price repairs — the workshop's estimate does)
   ├─ B4  outbox: ACK always; DOCS_MISSING / APPROVED / NCB_ADVISORY by status;
   │      rejections: NOTHING automatic — a human must confirm first
   └─ event: the rule + reason is written to the audit trail, so ops sees
      "R7: payout ₹6,750 ≤ ₹25,000 at a network garage -> fast track" on
      every claim the engine touched
```

Every automated decision is visible and overridable: the ops case pane shows the flags and the exact rule reason ("Automated decision — human can override"), and the customer timeline gets a plain-language sentence instead of rule jargon.

## Tests

Start from a clean API on `:8000` without a Gemini key (the Python checks reset the database themselves):

```bash
GEMINI_API_KEY= CLAIMDESK_SLA_INTERVAL=0 .venv/Scripts/python run.py --api      # in one terminal

# backend contract + business rules (each prints N/N)
.venv/Scripts/python check_practice.py http://localhost:8000   # judge fixtures, 7/7
.venv/Scripts/python engine_check.py                           # payout + triage oracle
.venv/Scripts/python privacy_check.py                          # customer view never leaks internals
.venv/Scripts/python photo_check.py                            # raw upload, magic bytes, visibility
.venv/Scripts/python garage_flow_check.py                      # workshop estimate flow
.venv/Scripts/python review_fixes_check.py
.venv/Scripts/python retriage_check.py
.venv/Scripts/python l1_check.py                               # Level 1 acceptance checklist (slower)
.venv/Scripts/python api_schema_check.py                       # live responses match the documented schemas
curl -X POST localhost:8000/api/admin/reset -d '{}' && curl -X POST localhost:8000/api/admin/run-sla -H 'Content-Type: application/json' -d '{"now":"2026-12-12T18:00:00"}'   # SLA: exactly 3 actions

# frontend: generated types are current, typecheck, unit tests, then Playwright
npx --prefix web playwright install chromium    # one-time
npm --prefix web test
```

`npm --prefix web test` runs `gen:api --check`, `tsc`, Vitest (`web/tests/unit`: customer journey rules, WCAG AA contrast of every token pair) and Playwright (`web/tests/e2e`). Playwright starts the keyless API and the Vite dev servers itself, or reuses ones already running:

- `journey.spec.ts` — files a claim in the customer portal on a 390×844 phone (with a damage photo), routes it to a workshop in ops (plus an internal note), prices it in the workshop portal on a phone, approves it in ops, and checks the approved payout — and the absence of the internal note — in the customer tracker.
- `states.spec.ts` — loading, empty, validation-error and retry states in all three portals (failures injected at the network layer), drafts surviving reloads, no sideways scroll on phones.
- `ai.spec.ts` — both AI workflows without a key: the assistant hands off to the form; the copilot brief works and recommendations say offline.

Each run refreshes the screenshots in `docs/screenshots/` (realistic data, mobile customer and workshop, desktop ops).

## FAQ

**I'm not registered — my vehicle number isn't found. Can I register and file a claim?**
You can only file a claim if you have already purchased a policy from us. At the time of policy purchase, you would have registered — your policy and vehicle details are exactly the record the claim form verifies. If you haven't bought a policy yet, buy one first (contact us or your agent); once it's issued, your details will be found here and claiming takes two minutes. If you *do* hold a policy and the lookup still fails, check both values for typos against your policy document — they must match exactly. The filing wizard shows this guidance inline the moment a lookup fails.

## Design notes (the "why" behind the code)

- **`backend/rules.py` is the single source of truth** for statuses, claim types and the B1 document matrix — the portals read it via `/api/meta`, and Level 2's engine will import the same constants instead of redefining them.
- **New claims enter as `SUBMITTED` in Level 1** on purpose: manual triage is the "before" world. Level 2 replaces that with the R1–R8 engine at filing time.
- **Note text never reaches the customer timeline** — the event shows "Update from the claims team", the content stays internal.
