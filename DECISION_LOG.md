# Decision log

- **11:20:** I chose two static vanilla-JS frontends + one Flask backend over a single React SPA, because three processes on three ports is a hard requirement, and a zero-build stack removes install/build risk on a 4-hour clock.
- **11:25:** I chose SQLite (file-backed) over in-memory dicts, because "data survives a restart" is an explicit L1 acceptance criterion and a reset must restore seed data exactly.
- **11:40:** I chose to put statuses, claim types and the B1 document matrix in one shared `backend/rules.py`, because both apps need the same vocabulary and L2's engine will build on the same constants.
- **11:45:** I chose to make `claim_events` a single append-only table feeding both the customer timeline and the ops audit trail, because "ops acts → customer sees" consistency then can't drift — they read the same rows.
- **11:50:** I chose SUBMITTED as the entry status for new claims in L1 (manual triage), because L1 is deliberately the "before" world the problem statement describes; L2's rules engine will set the status automatically on filing.
- **12:05:** I chose to keep ops note *text* out of the customer timeline (event shows "Update from the claims team", not the content), because notes are internal per the brief, but the customer should still see that the claim moved.
- **12:10:** I chose to compute `missing_documents` for every claim regardless of triage outcome, because B1 is step 1 of the pipeline before triage; logged as an assumption in the product note.
- **12:30:** After a dry-run review I chose to give the customer app its own endpoint (`GET /api/customer/claims/<id>`) with a server-enforced field allowlist and a `detail_public` column on events, over filtering in the browser, because privacy boundaries belong in the API — the browser can be opened, but the API is the contract.
- **12:32:** I chose to keep honouring caller-supplied `reported_at` on the contract endpoint (validated, no future dates) while the customer app stops sending it entirely, because the judges' fixtures require a backdated report to test LATE_INTIMATION, but our own app must not be able to backdate — the server stamps what it witnesses.
