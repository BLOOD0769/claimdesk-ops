"""SQLite persistence for ClaimDesk.

One database file (claimdesk.db) behind the backend on :8000 -- both apps
read and write through it, so data survives restarts and a reset puts it
back to exactly the seed data.
"""
import json
import re
import sqlite3
from contextlib import contextmanager
from pathlib import Path

from engine.flags import compute_flags
from engine.payout import compute_payout

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
DB_PATH = ROOT / "claimdesk.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS policies (
    policy_no                TEXT PRIMARY KEY,
    holder_first_name        TEXT NOT NULL,
    city                     TEXT NOT NULL,
    make_model               TEXT NOT NULL,
    reg_no                   TEXT NOT NULL,
    first_registration_date  TEXT NOT NULL,
    idv_inr                  INTEGER NOT NULL,
    start_date               TEXT NOT NULL,
    end_date                 TEXT NOT NULL,
    zero_dep_addon           INTEGER NOT NULL DEFAULT 0,
    ncb_percent              INTEGER NOT NULL DEFAULT 0,
    base_od_premium_inr      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS claim_photos (
    claim_id      TEXT NOT NULL REFERENCES claims(claim_id),
    kind          TEXT NOT NULL DEFAULT 'damage',
    filename      TEXT NOT NULL,
    content_type  TEXT NOT NULL,
    size_bytes    INTEGER NOT NULL,
    data          BLOB NOT NULL,
    uploaded_at   TEXT NOT NULL,
    PRIMARY KEY (claim_id, kind)
);

CREATE TABLE IF NOT EXISTS garages (
    garage_id  TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    city       TEXT NOT NULL,
    network    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS claims (
    claim_id            TEXT PRIMARY KEY,
    policy_no           TEXT NOT NULL REFERENCES policies(policy_no),
    claim_type          TEXT NOT NULL,
    incident_date       TEXT NOT NULL,
    reported_at         TEXT NOT NULL,
    garage_id           TEXT NOT NULL REFERENCES garages(garage_id),
    description         TEXT NOT NULL DEFAULT '',
    declarations        TEXT NOT NULL DEFAULT '{}',
    documents_submitted TEXT NOT NULL DEFAULT '[]',
    estimate            TEXT NOT NULL DEFAULT '[]',
    status              TEXT NOT NULL,
    status_updated_at   TEXT,
    reminders_sent      INTEGER NOT NULL DEFAULT 0,
    last_reminder_at    TEXT,
    approved_amount_inr INTEGER,
    created_at          TEXT NOT NULL,
    estimated_payable_inr INTEGER,      -- Part A engine result at filing
    payout_breakdown    TEXT,           -- JSON breakdown behind that estimate
    officer_reason      TEXT,           -- latest customer-facing reason from ops
    flags               TEXT NOT NULL DEFAULT '[]', -- B2 flags + triage flags (JSON)
    garage_request      TEXT            -- JSON: ops' estimate request to the
                                        -- garage + the garage's verified lines
);

CREATE TABLE IF NOT EXISTS claim_events (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id  TEXT NOT NULL REFERENCES claims(claim_id),
    at        TEXT NOT NULL,
    actor     TEXT NOT NULL,            -- customer | ops | engine | sla | agent
    action    TEXT NOT NULL,            -- FILED | STATUS_CHANGED | NOTE_ADDED | DOCS_ADDED ...
    detail    TEXT NOT NULL DEFAULT '', -- internal wording (ops app)
    detail_public TEXT NOT NULL DEFAULT '' -- customer-safe wording (customer app);
                                          -- empty = event is not shown to the customer
);

CREATE TABLE IF NOT EXISTS notes (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id TEXT NOT NULL REFERENCES claims(claim_id),
    at       TEXT NOT NULL,
    author   TEXT NOT NULL,
    text     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id TEXT NOT NULL REFERENCES claims(claim_id),
    at       TEXT NOT NULL,
    to_role  TEXT NOT NULL,             -- customer | ops_lead
    template TEXT NOT NULL,             -- ACK | DOCS_MISSING | APPROVED | ...
    payload  TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_events_claim ON claim_events(claim_id, id);
CREATE INDEX IF NOT EXISTS idx_notes_claim  ON notes(claim_id, id);
"""


@contextmanager
def connect(*, write=False):
    """One connection per operation. Writers lock before reading mutable state."""
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        if write:
            conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.commit()
    finally:
        conn.close()


def _load_json(name):
    with open(DATA_DIR / name, encoding="utf-8") as f:
        return json.load(f)


def _seed(conn):
    """Load the kit's seed data. The claims table must end up exactly as
    seed_claims.json describes it -- same ids, statuses and fields."""
    today = _load_json("policies.json")["today"]

    for p in _load_json("policies.json")["policies"]:
        conn.execute(
            """INSERT INTO policies VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                p["policy_no"], p["holder_first_name"], p["city"],
                p["vehicle"]["make_model"], p["vehicle"]["reg_no"],
                p["vehicle"]["first_registration_date"], p["idv_inr"],
                p["start_date"], p["end_date"],
                1 if p["zero_dep_addon"] else 0,
                p["ncb_percent"], p["base_od_premium_inr"],
            ),
        )

    for g in _load_json("garages.json")["garages"]:
        conn.execute(
            "INSERT INTO garages VALUES (?,?,?,?)",
            (g["garage_id"], g["name"], g["city"], 1 if g["network"] else 0),
        )

    for c in _load_json("seed_claims.json")["claims"]:
        conn.execute(
            """INSERT INTO claims (
                   claim_id, policy_no, claim_type, incident_date, reported_at,
                   garage_id, description, declarations, documents_submitted,
                   estimate, status, status_updated_at, reminders_sent,
                   last_reminder_at, approved_amount_inr, created_at,
                   estimated_payable_inr, payout_breakdown, officer_reason, flags
               ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                c["claim_id"], c["policy_no"], c["claim_type"],
                c["incident_date"], c["reported_at"], c["garage_id"],
                c.get("description", ""),
                json.dumps(c.get("declarations", {})),
                json.dumps(c.get("documents_submitted", [])),
                json.dumps(c.get("estimate", [])),
                c["status"], c.get("status_updated_at"),
                c.get("reminders_sent", 0), c.get("last_reminder_at"),
                c.get("approved_amount_inr"), c["reported_at"],
                None, None, None, "[]",
            ),
        )
        # Synthesize a readable history for seeded claims (display-only;
        # the claims table itself stays exactly the seed data).
        conn.execute(
            "INSERT INTO claim_events (claim_id, at, actor, action, detail, detail_public) VALUES (?,?,?,?,?,?)",
            (c["claim_id"], c["reported_at"], "customer", "FILED",
             "Claim filed", "Claim filed"),
        )
        if c.get("status_updated_at"):
            conn.execute(
                "INSERT INTO claim_events (claim_id, at, actor, action, detail, detail_public) VALUES (?,?,?,?,?,?)",
                (c["claim_id"], c["status_updated_at"], "ops", "STATUS_CHANGED",
                 f"Status set to {c['status']}", f"Moved to {c['status']}"),
            )

        # Run the Part A payout engine for the estimate view. Seed claims
        # arrived with their own history, so rejected ones keep payout 0
        # (an exclusion means nothing is payable); everything else gets
        # the engine's estimate, which reproduces every seed
        # approved_amount_inr exactly.
        policy_row = conn.execute(
            "SELECT * FROM policies WHERE policy_no = ?", (c["policy_no"],)
        ).fetchone()
        placeholders = ", ".join("?" for _ in ("FAST_TRACK_APPROVED", "APPROVED", "SETTLED"))
        prior = conn.execute(
            f"""SELECT COUNT(*) FROM claims
                WHERE policy_no = ? AND claim_id != ?
                  AND status IN ({placeholders})
                  AND incident_date BETWEEN ? AND ?""",
            (c["policy_no"], c["claim_id"], "FAST_TRACK_APPROVED",
             "APPROVED", "SETTLED", policy_row["start_date"], policy_row["end_date"]),
        ).fetchone()[0]
        breakdown = None
        if c["status"] in ("REJECTED", "REJECT_RECOMMENDED"):
            conn.execute(
                "UPDATE claims SET estimated_payable_inr = 0 WHERE claim_id = ?",
                (c["claim_id"],),
            )
        else:
            breakdown = compute_payout(
                dict(policy_row), c["claim_type"], c["incident_date"],
                c.get("estimate", []), prior)
            conn.execute(
                "UPDATE claims SET estimated_payable_inr = ?, payout_breakdown = ? WHERE claim_id = ?",
                (breakdown["estimated_payable_inr"], json.dumps(breakdown), c["claim_id"]),
            )

        # B2 flags for seeded claims too — a claim's flags describe the
        # claim (late report, duplicate, ...) regardless of how it arrived
        # in the system. Without this, seeded DOCS_PENDING claims would
        # silently skip R5 when their documents arrive and re-triage.
        dups = conn.execute(
            """SELECT COUNT(*) FROM claims
               WHERE policy_no = ? AND claim_id != ?
                 AND status NOT IN ('REJECTED', 'AUTO_CLOSED', 'WITHDRAWN')
                 AND abs(julianday(incident_date) - julianday(?)) <= 3.0""",
            (c["policy_no"], c["claim_id"], c["incident_date"]),
        ).fetchone()[0]
        gross = sum(int(l.get("amount_inr", 0)) for l in c.get("estimate", []))
        payable = breakdown["estimated_payable_inr"] if breakdown else 0
        flags = compute_flags(
            dict(policy_row), c["claim_type"], c["incident_date"],
            c["reported_at"], gross, payable, prior, dups)
        conn.execute("UPDATE claims SET flags = ? WHERE claim_id = ?",
                     (json.dumps(flags), c["claim_id"]))
    return today


def init_db(force=False):
    """Create + seed the database. force=True drops everything first,
    which is exactly what POST /api/admin/reset must do."""
    tables = ("claim_photos", "notifications", "notes", "claim_events",
              "claims", "garages", "policies")
    reset_sql = "".join(f"DROP TABLE IF EXISTS {table};\n" for table in tables) if force else ""
    with connect() as conn:
        if not force:
            conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript("BEGIN IMMEDIATE;\n" + reset_sql + SCHEMA)
        _migrate(conn)
        empty = conn.execute("SELECT COUNT(*) FROM claims").fetchone()[0] == 0
        if empty:
            _seed(conn)


def _migrate(conn):
    """Lightweight column migration for databases created before a
    feature landed. CREATE TABLE IF NOT EXISTS won't add columns to an
    existing file, so a restart on an old claimdesk.db would otherwise
    crash the new endpoints. ALTER TABLE is a no-op if run twice via the
    duplicate-column check."""
    have = {r[1] for r in conn.execute("PRAGMA table_info(claims)")}
    if "garage_request" not in have:
        conn.execute("ALTER TABLE claims ADD COLUMN garage_request TEXT")
    # claim_photos gained the `kind` column (damage / driving_licence /
    # rc) with a composite key. An old single-photo table can't be
    # ALTERed into that — drop it and let the new schema recreate.
    # Photos are reproducible demo state (a reset wipes them anyway),
    # so losing pre-upgrade uploads is acceptable.
    photo_cols = {r[1] for r in conn.execute("PRAGMA table_info(claim_photos)")}
    if photo_cols and "kind" not in photo_cols:
        conn.execute("DROP TABLE claim_photos")


def next_claim_id(conn):
    """Continue the seed sequence: CL-0117, CL-0118, ..."""
    rows = conn.execute("SELECT claim_id FROM claims").fetchall()
    highest = 100
    for r in rows:
        m = re.fullmatch(r"CL-(\d+)", r["claim_id"])
        if m:
            highest = max(highest, int(m.group(1)))
    return f"CL-{highest + 1:04d}"
