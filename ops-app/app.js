/* ClaimDesk ops app logic.
   Queue with filters + sorting, detail drawer with actions and audit trail.
   Every action records an event the customer can see on their timeline. */

const API = "http://localhost:8000";
const $ = (id) => document.getElementById(id);

const DOC_LABELS = {
  RC: "Registration certificate (RC)",
  DRIVING_LICENCE: "Driving licence",
  REPAIR_ESTIMATE: "Repair estimate",
  PHOTOS: "Photos of damage",
  FIR: "FIR copy",
  BOTH_KEYS: "Both keys",
};

// B2 + triage flags, in words a human reads at a glance.
const FLAG_LABELS = {
  EARLY_CLAIM: "Early claim",
  LATE_INTIMATION: "Late intimation",
  DUPLICATE_SUSPECTED: "Duplicate suspected",
  TOTAL_LOSS_CANDIDATE: "Total loss candidate",
  HIGH_VALUE: "High value",
  ZERO_DEP_EXHAUSTED: "Zero-dep exhausted",
  NCB_ADVISORY: "NCB advisory",
  POLICY_INACTIVE: "Policy inactive",
  EXCLUSION: "Exclusion",
};

let currentDetailId = null;
let currentDetail = null;

/* ---------------- helpers ---------------- */

async function api(path, options = {}) {
  const opts = {
    headers: { "Content-Type": "application/json", ...sessionHeaders() },
    ...options,
  };
  if (opts.body && typeof opts.body !== "string") opts.body = JSON.stringify(opts.body);
  let resp;
  try {
    resp = await fetch(API + path, opts);
  } catch {
    throw new Error("Backend unreachable on :8000 — is run.py still up?");
  }
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401) { showGate(); throw new Error(data.error?.message || "Sign in required."); }
  if (!resp.ok) throw new Error(data.error?.message || "Request failed.");
  return data;
}

/* ---------------- ops sign-in ---------------- */

// The ops area sits behind a shared team passcode (backend env
// CLAIMDESK_OPS_KEY). It guards statuses, notes and the queue — the
// actions only the claims team may take. Session-scoped: closing the
// tab signs out.
function sessionHeaders() {
  return sessionStorage.opsKey ? { "X-Ops-Key": sessionStorage.opsKey } : {};
}

function showGate() {
  $("gate").hidden = false;
  $("app").hidden = true;
}

$("gate-form").onsubmit = async (e) => {
  e.preventDefault();
  sessionStorage.opsKey = $("gate-key").value.trim();
  try {
    window.META = await api("/api/meta"); // any call proves the key
    $("gate").hidden = true;
    $("app").hidden = false;
    $("gate-key").value = "";
    $("gate-error").hidden = true;
    loadQueue();
  } catch (e2) {
    sessionStorage.removeItem("opsKey");
    $("gate-error").textContent = "That passcode didn't match. Try again.";
    $("gate-error").hidden = false;
  }
};

// Escape user-controlled text before it touches innerHTML. Customers
// control claim descriptions, item names and (via the API contract)
// even claim IDs — without this, filing a claim is enough to run
// script in the OPS team's browser. Everything rendered goes through esc().
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

let toastTimer;
function toast(message, isError = true) {
  const el = $("toast");
  el.textContent = message;
  el.classList.toggle("error", isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

function fmtINR(n) { return "₹" + Number(n || 0).toLocaleString("en-IN"); }

function fmtWhen(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(d) ? iso
    : d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function daysWaiting(iso) {
  if (!iso) return 0;
  const ms = Date.now() - new Date(iso).getTime();
  return Math.max(0, Math.floor(ms / 86400000));
}

function openClaims(c) {
  const bits = [];
  if (c.missing_documents.length) bits.push(`${c.missing_documents.length} doc${c.missing_documents.length > 1 ? "s" : ""} missing`);
  if (!c.estimate_total_inr) bits.push("estimate pending");
  return bits.join(" · ");
}

/* ---------------- queue ---------------- */

async function loadQueue() {
  const params = new URLSearchParams();
  if ($("f-q").value.trim()) params.set("q", $("f-q").value.trim());
  if ($("f-status").value) params.set("status", $("f-status").value);
  if ($("f-type").value) params.set("type", $("f-type").value);
  params.set("sort", $("f-sort").value);

  const el = $("queue");
  try {
    const data = await api("/api/claims?" + params.toString());
    renderQueue(data.claims);
    const filtered = Boolean($("f-q").value || $("f-status").value || $("f-type").value);
    $("btn-clear").hidden = !filtered;
    $("queue-count").textContent =
      `${data.count} claim${data.count === 1 ? "" : "s"} in view` +
      (filtered ? " (filtered)" : " · full queue");
  } catch (e) {
    el.innerHTML = `<p class="empty">${e.message}</p>`;
    $("queue-count").textContent = "Backend offline";
  }
}

function renderQueue(claims) {
  const el = $("queue");
  if (!claims.length) {
    el.innerHTML = `<p class="empty">No claims match these filters.<br>
      <button class="btn" style="margin-top:10px" onclick="clearFilters()">Clear all filters</button></p>`;
    return;
  }
  el.innerHTML = `
    <table class="qtable">
      <thead><tr>
        <th>Claim</th><th>Policyholder</th><th>Type</th><th>Status</th>
        <th>Garage</th><th class="num">Estimate</th><th>Reported</th><th class="num">Waiting</th>
      </tr></thead>
      <tbody>
        ${claims.map((c) => {
          const days = daysWaiting(c.status_updated_at);
          return `
          <tr data-id="${esc(c.claim_id)}">
            <td data-label="Claim"><span class="qid">${esc(c.claim_id)}</span>
              ${openClaims(c) ? `<div class="doc-flag">${esc(openClaims(c))}</div>` : ""}</td>
            <td data-label="Holder">${esc(c.holder_first_name)}
              <div class="qsub">${esc(c.policy_no)} · ${esc(c.make_model)}</div></td>
            <td data-label="Type">${esc(c.claim_type)}</td>
            <td data-label="Status"><span class="status-chip st-${esc(c.status)}">${esc(c.status.replaceAll("_", " "))}</span></td>
            <td data-label="Garage">${esc(c.garage_name)}
              <div class="qsub">${c.garage_network ? "network · cashless" : "out of network"}</div></td>
            <td class="num" data-label="Estimate">${c.estimate_total_inr ? fmtINR(c.estimate_total_inr) : "—"}</td>
            <td data-label="Reported">${fmtWhen(c.reported_at)}</td>
            <td class="num ${days >= 5 ? "waiting-hot" : ""}" data-label="Waiting">${days}d</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>`;
  el.querySelectorAll("tr[data-id]").forEach((tr) => {
    tr.onclick = () => openDetail(tr.dataset.id);
  });
}

function clearFilters() {
  $("f-q").value = ""; $("f-status").value = ""; $("f-type").value = "";
  loadQueue();
}
window.clearFilters = clearFilters;

/* ---------------- detail drawer ---------------- */

async function openDetail(id) {
  currentDetailId = id;
  $("backdrop").hidden = false;
  $("drawer").hidden = false;
  $("d-body").innerHTML = `<p class="empty">Loading…</p>`;
  $("d-title").textContent = id;
  try {
    currentDetail = await api(`/api/claims/${id}`);
    renderDetail(currentDetail);
  } catch (e) {
    $("d-body").innerHTML = `<p class="empty">${e.message}</p>`;
  }
}

function closeDetail() {
  $("backdrop").hidden = true;
  $("drawer").hidden = true;
  currentDetailId = null;
  currentDetail = null;
}

function renderDetail(d) {
  const c = d.claim, p = d.policy, g = d.garage;
  $("d-title").textContent = c.claim_id;
  $("d-sub").innerHTML = `<span class="status-chip st-${esc(c.status)}">${esc(c.status.replaceAll("_", " "))}</span>
    &nbsp; ${esc(c.claim_type)} · reported ${fmtWhen(c.reported_at)}`;

  const submitted = new Set(c.documents_submitted);
  const docsHtml = d.required_documents.map((doc) => `
    <span class="doc-chip ${submitted.has(doc) ? "" : "missing"}">
      ${submitted.has(doc) ? "✓" : "✗"} ${esc(DOC_LABELS[doc] || doc)}
    </span>`).join("");
  const extra = c.documents_submitted.filter((x) => !d.required_documents.includes(x));
  const extraHtml = extra.map((doc) => `<span class="doc-chip">+ ${esc(DOC_LABELS[doc] || doc)}</span>`).join("");

  const estRows = c.estimate.map((l) => `
    <tr><td>${esc(l.item)}</td><td>${esc(l.part_type)}</td><td class="num">${fmtINR(l.amount_inr)}</td></tr>`).join("");

  const notesHtml = d.notes.length
    ? d.notes.map((n) => `
        <div class="note-card">${esc(n.text)}
          <div class="n-meta">${esc(n.author)} · ${fmtWhen(n.at)}</div></div>`).join("")
    : `<p class="qsub" style="margin:4px 0">No internal notes yet.</p>`;

  $("d-body").innerHTML = `
    <div class="d-section">
      <h3>Actions</h3>
      <div class="action-row">
        <select id="a-status">
          <option value="">Change status…</option>
          ${window.META.statuses.map((s) =>
            `<option value="${s}" ${s === c.status ? "selected" : ""}>${s}</option>`).join("")}
        </select>
        <button class="btn btn-primary" id="a-save-status">Save status</button>
      </div>
      <input id="a-reason" type="text" placeholder="Reason for the change — the customer sees this"
             style="margin-top:8px" value="${esc(c.officer_reason || "")}">
      <textarea id="a-note" rows="2" placeholder="Internal note (customer never sees these)…" style="margin-top:8px"></textarea>
      <button class="btn" id="a-save-note" style="margin-top:8px">Add note</button>
    </div>

    <div class="d-section">
      <h3>Automated decision <span class="qsub">(engine, at filing — human can override)</span></h3>
      ${(c.flags || []).length
        ? `<div class="flag-chips">${c.flags.map((f) =>
            `<span class="flag-chip">${esc(FLAG_LABELS[f] || f)}</span>`).join("")}</div>`
        : `<p class="qsub" style="margin:4px 0">No flags raised.</p>`}
      ${(() => {
        const t = d.events.filter((e) => e.action === "TRIAGED").slice(-1)[0];
        return t ? `<p class="triage-reason">${esc(t.detail)}</p>`
                 : `<p class="qsub" style="margin:4px 0">Trialed manually (filed before the engine landed).</p>`;
      })()}
    </div>

    <div class="d-section">
      <h3>Policy &amp; vehicle</h3>
      <dl class="kv">
        <dt>Policyholder</dt><dd>${esc(p.holder_first_name)} (${esc(p.city)})</dd>
        <dt>Policy</dt><dd>${esc(p.policy_no)} · ${fmtWhen(p.start_date)} → ${fmtWhen(p.end_date)}</dd>
        <dt>Vehicle</dt><dd>${esc(p.make_model)} · ${esc(p.reg_no)}</dd>
        <dt>First registered</dt><dd>${p.first_registration_date}</dd>
        <dt>IDV</dt><dd>${fmtINR(p.idv_inr)}</dd>
        <dt>Add-ons</dt><dd>${p.zero_dep_addon ? "zero-depreciation" : "standard"} · NCB ${p.ncb_percent}%</dd>
        <dt>Coverage check</dt><dd>${incidentCovered(c, p)}</dd>
      </dl>
    </div>

    <div class="d-section">
      <h3>Incident</h3>
      <dl class="kv">
        <dt>Date</dt><dd>${esc(c.incident_date)}</dd>
        <dt>Description</dt><dd>${esc(c.description || "—")}</dd>
        <dt>Declarations</dt><dd>
          ${c.declarations.driver_had_valid_licence ? "valid licence" : "<strong>NO valid licence</strong>"} ·
          ${c.declarations.alcohol_involved ? "<strong>alcohol involved</strong>" : "no alcohol"} ·
          ${c.declarations.commercial_use ? "<strong>commercial use</strong>" : "private use"} ·
          cause: ${esc(c.declarations.cause)}</dd>
        <dt>Garage</dt><dd>${esc(g.name)}, ${esc(g.city)} — ${g.network ? "network (cashless)" : "out of network (reimbursement)"}</dd>
      </dl>
    </div>

    <div class="d-section">
      <h3>Documents</h3>
      <div class="doc-chips">${docsHtml}${extraHtml}</div>
      ${d.missing_documents.length
        ? `<p class="doc-flag" style="margin-top:8px">Missing: ${d.missing_documents.join(", ")}</p>`
        : `<p class="qsub" style="margin-top:8px">All required documents are in.</p>`}
    </div>

    <div class="d-section">
      <h3>Estimate ${c.estimate.length ? "" : "— pending from garage"}</h3>
      ${c.estimate.length ? `
        <table class="est">
          <thead><tr><th>Item</th><th>Part type</th><th class="num">Amount</th></tr></thead>
          <tbody>${estRows}
            <tr class="total"><td colspan="2">Gross total</td><td class="num">${fmtINR(d.estimate_total_inr)}</td></tr>
            ${d.estimated_payable_inr != null ? `
            <tr class="total"><td colspan="2">Estimated payout (Part A engine)</td><td class="num">${fmtINR(d.estimated_payable_inr)}</td></tr>` : ""}
          </tbody>
        </table>` : `<p class="qsub">No estimate lines yet.</p>`}
      ${d.payout_breakdown ? `
        <details style="margin-top:8px"><summary class="qsub">Payout breakdown (${d.payout_breakdown.zero_dep_applied ? "zero-dep applied" : "with depreciation"})</summary>
          <table class="est">
            <tbody>${d.payout_breakdown.lines.map((l) => `
              <tr><td>${esc(l.item)}</td><td>${esc(l.depreciation_percent)}% dep</td><td class="num">${fmtINR(l.payable_inr)}</td></tr>`).join("")}
            <tr class="total"><td colspan="2">After deductible</td><td class="num">${fmtINR(d.payout_breakdown.estimated_payable_inr)}</td></tr>
          </tbody></table>
        </details>` : ""}
      ${d.officer_reason ? `<p class="qsub" style="margin-top:8px">Current reason (customer-visible): ${esc(d.officer_reason)}</p>` : ""}
    </div>

    <div class="d-section">
      <h3>Internal notes</h3>
      ${notesHtml}
    </div>

    <div class="d-section">
      <h3>History (audit trail)</h3>
      <ul class="audit">
        ${d.events.slice().reverse().map((ev) => `
          <li><div class="a-when">${fmtWhen(ev.at)}</div>
              <div class="a-what">${esc(ev.detail || ev.action)}</div>
              <div class="a-actor">by ${esc(ev.actor)}</div></li>`).join("")}
      </ul>
    </div>`;

  $("a-save-status").onclick = saveStatus;
  $("a-save-note").onclick = saveNote;
}

// Lightweight coverage sanity check for the ops person (Level 2 automates
// this with R1/R2; showing it inline already saves a policy-document trip).
function incidentCovered(c, p) {
  const inc = new Date(c.incident_date);
  const start = new Date(p.start_date);
  const end = new Date(p.end_date);
  if (inc < start || inc > end) {
    return `<strong style="color:var(--red)">Policy not active on incident date</strong>`;
  }
  const excl = [];
  if (!c.declarations.driver_had_valid_licence) excl.push("no valid licence");
  if (c.declarations.alcohol_involved) excl.push("alcohol");
  if (c.declarations.commercial_use) excl.push("commercial use");
  if (["mechanical_breakdown", "wear_and_tear"].includes(c.declarations.cause)) excl.push("breakdown / wear & tear");
  return excl.length
    ? `<strong style="color:var(--red)">Possible exclusion: ${excl.join(", ")}</strong>`
    : `<span style="color:var(--green)">no obvious issues</span>`;
}

/* ---------------- ops actions ---------------- */

async function saveStatus() {
  const status = $("a-status").value;
  if (!status) { toast("Pick a status first."); return; }
  try {
    currentDetail = await api(`/api/claims/${currentDetailId}`, {
      method: "PATCH",
      body: { status, actor: "ops", reason: $("a-reason").value.trim() },
    });
    toast(`Status set to ${status}. Reason is visible to the customer.`, false);
    renderDetail(currentDetail);
    loadQueue();
  } catch (e) {
    toast(e.message);
  }
}

async function saveNote() {
  const text = $("a-note").value.trim();
  if (!text) { toast("Write the note first."); return; }
  try {
    currentDetail = await api(`/api/claims/${currentDetailId}/notes`, {
      method: "POST",
      body: { text, author: "Ops team" },
    });
    toast("Note added to the audit trail.", false);
    renderDetail(currentDetail);
  } catch (e) {
    toast(e.message);
  }
}

/* ---------------- wire up ---------------- */

$("btn-close").onclick = closeDetail;
$("backdrop").onclick = closeDetail;
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDetail(); });
$("btn-refresh").onclick = loadQueue;
$("f-q").addEventListener("input", debounce(loadQueue, 250));
$("f-status").onchange = loadQueue;
$("f-type").onchange = loadQueue;
$("f-sort").onchange = loadQueue;
$("btn-clear").onclick = clearFilters;

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

(async function boot() {
  // Returning with a stored passcode: prove it, unhide the app. No
  // passcode -> the gate first.
  if (!sessionStorage.opsKey) { showGate(); return; }
  try {
    window.META = await api("/api/meta");
    $("app").hidden = false;
    $("f-status").innerHTML =
      `<option value="">All statuses</option>` +
      window.META.statuses.map((s) => `<option value="${esc(s)}">${s.replaceAll("_", " ")}</option>`).join("");
  } catch (e) {
    showGate();
    return;
  }
  loadQueue();
})();
