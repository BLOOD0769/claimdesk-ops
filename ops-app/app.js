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
    headers: { "Content-Type": "application/json" },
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
  if (!resp.ok) throw new Error(data.error?.message || "Request failed.");
  return data;
}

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
      <h3>Garage estimate ${c.garage_request?.estimate ? "— received" : ""}</h3>
      ${(() => {
        const gr = c.garage_request;
        if (!gr) {
          const TERMINALS = ["REJECTED", "SETTLED", "AUTO_CLOSED", "WITHDRAWN"];
          const closed = TERMINALS.includes(c.status) || c.status === "GARAGE_ESTIMATE_PENDING";
          if (closed) {
            return `<p class="qsub" style="margin:4px 0">${c.status === "GARAGE_ESTIMATE_PENDING"
              ? "Waiting for the workshop's estimate — it appears here the moment they send it."
              : "This claim is closed — nothing left to estimate."}</p>`;
          }
          const engineDecided = c.status === "FAST_TRACK_APPROVED"
            || c.status === "CUSTOMER_CONFIRMATION_PENDING" || c.status === "DOCS_PENDING";
          return `
            <p class="qsub" style="margin:4px 0">${engineDecided
              ? `The engine priced this from the <b>customer's own estimate</b> — nothing
               independent yet. Send it to a workshop for verified, at-market numbers
               before you settle.`
              : `Docs verified and damage unclear? Send the car to a workshop for an
               itemised, at-market estimate. The garage prices every part; the engine
               re-runs depreciation on their numbers.`}</p>
            <div class="action-row">
              <select id="a-garage">
                ${window.GARAGES.map((g) => `<option value="${esc(g.garage_id)}">
                  ${esc(g.name)} — ${esc(g.city)}${g.network ? " (cashless)" : ""}</option>`).join("")}
              </select>
              <button class="btn btn-primary" id="a-send-garage">Send for estimate</button>
            </div>
            <input id="a-garage-note" type="text" placeholder="Note for the workshop (optional)"
                   style="margin-top:8px">`;
        }
        const lines = (gr.estimate || []).map((l) => `
          <tr><td>${esc(l.item)}</td><td>${esc(l.part_type)}</td><td class="num">${fmtINR(l.amount_inr)}</td></tr>`).join("");
        return `
          <dl class="kv">
            <dt>Sent to</dt><dd>${esc(gr.garage_name)} · ${fmtWhen(gr.requested_at)}</dd>
            ${gr.note ? `<dt>Note</dt><dd>${esc(gr.note)}</dd>` : ""}
            ${gr.estimate ? `
              <dt>Verified lines</dt><dd>
                <table class="est"><tbody>${lines}
                  <tr class="total"><td colspan="2">Workshop total</td>
                      <td class="num">${fmtINR(gr.total_inr)}</td></tr>
                </tbody></table>
              </dd>
              <dt>Received</dt><dd>${fmtWhen(gr.submitted_at)}</dd>` : `
              <dt>Status</dt><dd>Waiting for the workshop's estimate</dd>`}
          </dl>`;
      })()}
    </div>

    <div class="d-section" id="copilot-section">
      <h3>Copilot ✦ <span class="qsub">(drafts only — you decide)</span></h3>
      <button class="btn" id="a-copilot-brief" type="button">Load case brief</button>
      <button class="btn btn-primary" id="a-copilot-run" type="button" style="margin-left:6px">Ask the copilot</button>
      <div id="copilot-out" style="margin-top:10px"></div>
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
      ${d.photo ? `
      <div class="photo-row" style="margin-top:10px">
        <a href="${API}/api/claims/${encodeURIComponent(c.claim_id)}/photo" target="_blank" title="Open full size">
          <img class="damage-photo" src="${API}/api/claims/${encodeURIComponent(c.claim_id)}/photo"
               alt="Damage photo from the customer">
        </a>
        <span class="qsub">Damage photo from the customer (${d.photo.size_bytes < 1024 ? "<1 KB" : Math.round(d.photo.size_bytes / 1024) + " KB"}
          · ${esc(d.photo.content_type.replace("image/", ""))} · sent ${fmtWhen(d.photo.uploaded_at)}) — click to enlarge.</span>
      </div>` : `<p class="qsub" style="margin-top:8px">No damage photo attached.</p>`}
    </div>

    <div class="d-section">
      <h3>Identity documents <span class="qsub">(officer only — never shown to the workshop)</span></h3>
      ${(() => {
        const docs = d.doc_photos || {};
        const cards = [
          { kind: "driving_licence", label: "Driving licence", meta: docs.driving_licence },
          { kind: "rc", label: "Vehicle RC", meta: docs.rc },
        ];
        const rendered = cards.map((k) => k.meta ? `
          <div class="photo-row" style="margin-top:8px">
            <a href="${API}/api/claims/${encodeURIComponent(c.claim_id)}/photo?kind=${k.kind}" target="_blank" title="Open full size">
              <img class="damage-photo" src="${API}/api/claims/${encodeURIComponent(c.claim_id)}/photo?kind=${k.kind}"
                   alt="${k.label} photo from the customer">
            </a>
            <span class="qsub">${k.label} (${k.meta.size_bytes < 1024 ? "<1 KB" : Math.round(k.meta.size_bytes / 1024) + " KB"}
              · sent ${fmtWhen(k.meta.uploaded_at)}) — click to enlarge.</span>
          </div>` : "").join("");
        return rendered || `<p class="qsub" style="margin:4px 0">No licence/RC photos attached — the customer can still add them from their tracker.</p>`;
      })()}
    </div>

    <div class="d-section">
      <h3>Documents</h3>
      <div class="doc-chips">${docsHtml}${extraHtml}</div>
      ${d.missing_documents.length
        ? `<p class="doc-flag" style="margin-top:8px">Missing: ${d.missing_documents.join(", ")}</p>`
        : `<p class="qsub" style="margin-top:8px">All required documents are in.</p>`}
    </div>

    <div class="d-section">
      <h3>Estimate & payout ${d.payout_breakdown?.source === "garage_estimate" ? "— priced from the workshop's verified quote" : (c.estimate.length ? "" : "— pending from garage")}</h3>
      ${(() => {
        const pb = d.payout_breakdown;
        const garageSrc = pb?.source === "garage_estimate";
        if (!c.estimate.length && !garageSrc) return `<p class="qsub">No estimate lines yet.</p>`;
        // The money follows the workshop's numbers once they've priced the
        // job — show THAT chain as the primary table (gross -> depreciation
        // -> deductible -> payout), with the customer's original estimate
        // collapsed underneath for reference. No more mixing: the payout
        // never sits under the customer's lines as if it were derived
        // from them.
        const lineRows = (garageSrc ? (c.garage_request?.estimate || []) : (c.estimate || []))
          .map((l) => `<tr><td>${esc(l.item)}</td><td>${esc(l.part_type)}</td><td class="num">${fmtINR(l.amount_inr)}</td></tr>`)
          .join("");
        const gross = garageSrc ? (pb.gross_estimate_inr ?? c.garage_request?.total_inr ?? 0) : d.estimate_total_inr;
        const dep = pb?.total_depreciation_inr ?? 0;
        const afterDep = Math.max(0, gross - dep);
        const capped = pb?.capped_at_idv;
        const chain = pb ? `
          <table class="est">
            <thead><tr><th>${garageSrc ? "Workshop-verified repair" : "Repair (per the customer's estimate)"}</th><th>Part type</th><th class="num">Cost</th></tr></thead>
            <tbody>${lineRows}
              <tr class="total"><td colspan="2">${garageSrc ? "Workshop total" : "Gross total"}</td><td class="num">${fmtINR(gross)}</td></tr>
            </tbody>
          </table>
          <table class="est" style="margin-top:8px">
            <tbody>
              <tr><td colspan="2">Repair cost the payout starts from</td><td class="num">${fmtINR(gross)}</td></tr>
              <tr><td colspan="2">− Depreciation ${pb.zero_dep_applied ? "(waived — zero-dep add-on)" : `(by part type & car age${garageSrc ? ", on the workshop's prices" : ""})`}</td>
                  <td class="num">${dep ? "− " + fmtINR(dep) : fmtINR(0)}</td></tr>
              <tr><td colspan="2">= After depreciation</td><td class="num">${fmtINR(afterDep)}</td></tr>
              <tr><td colspan="2">− Deductible (standard, per claim)</td><td class="num">− ${fmtINR(pb.deductible_inr)}</td></tr>
              ${capped ? `<tr><td colspan="2">Capped at the car's IDV</td><td class="num">${fmtINR(pb.idv_inr)}</td></tr>` : ""}
              <tr class="total"><td colspan="2">= Estimated payout</td><td class="num">${fmtINR(pb.estimated_payable_inr)}</td></tr>
            </tbody>
          </table>` : "";
        // The other side's original numbers, for comparison.
        const other = garageSrc && c.estimate.length ? `
          <details style="margin-top:8px">
            <summary class="qsub">What the customer originally estimated (${fmtINR(d.estimate_total_inr)}) — for reference only, the payout above follows the workshop</summary>
            <table class="est">
              <thead><tr><th>Item</th><th>Part type</th><th class="num">Amount</th></tr></thead>
              <tbody>${estRows}</tbody>
            </table>
          </details>` : (!garageSrc && pb && c.estimate.length ? `
          <details style="margin-top:8px">
            <summary class="qsub">Line-by-line depreciation (${pb.zero_dep_applied ? "zero-dep applied" : "by part type & age"})</summary>
            <table class="est">
              <tbody>${pb.lines.map((l) => `
                <tr><td>${esc(l.item)}</td><td>${esc(l.depreciation_percent)}% dep</td><td class="num">${fmtINR(l.payable_inr)}</td></tr>`).join("")}
            </tbody></table>
          </details>` : "");
        return chain + other;
      })()}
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
  const sendGarage = $("a-send-garage");
  if (sendGarage) sendGarage.onclick = sendGarageRequest;
  const briefBtn = $("a-copilot-brief");
  if (briefBtn) briefBtn.onclick = () => loadCopilotBrief();
  const runBtn = $("a-copilot-run");
  if (runBtn) runBtn.onclick = () => runCopilot();
}

/* ---------------- L3 copilot ----------------
   The brief is server-gathered fact; the recommendation is an LLM draft
   clamped to the transition rules. Nothing applies itself: applying
   prefills the SAME status/reason controls a human uses. */

let copilotBrief = null;

async function loadCopilotBrief() {
  const out = $("copilot-out");
  out.innerHTML = `<p class="qsub">Gathering the case file…</p>`;
  try {
    const resp = await api(`/api/agent/copilot/${currentDetailId}/brief`);
    copilotBrief = resp.brief;
    const b = resp.brief;
    const pb = b.payout_breakdown;
    out.innerHTML = `
      <dl class="kv">
        <dt>Flags</dt><dd>${b.claim.flags.length ? b.claim.flags.map((f) => esc(f)).join(", ") : "—"}</dd>
        <dt>Customer estimate</dt><dd>₹${Number(b.customer_estimate_total_inr).toLocaleString("en-IN")}${(b.claim.estimate || []).length ? "" : " (no lines!)"}</dd>
        <dt>Engine payable</dt><dd>${b.estimated_payable_inr == null ? "—" : "₹" + Number(b.estimated_payable_inr).toLocaleString("en-IN")}${pb ? ` <span class="qsub">(${esc(pb.source || "engine")})</span>` : ""}</dd>
        <dt>Docs missing</dt><dd>${b.missing_documents.length ? b.missing_documents.map((d) => esc(d)).join(", ") : "none"}</dd>
        <dt>Prior claims (policy)</dt><dd>${b.prior_claims_on_policy.length
          ? b.prior_claims_on_policy.map((p) => `${esc(p.claim_id)} ${esc(p.status)}`).join(" · ")
          : "none"}</dd>
        <dt>Allowed next</dt><dd>${b.allowed_next_statuses.map((s) => esc(s)).join(", ") || "terminal"}</dd>
      </dl>
      ${resp.llm_available ? "" : `<p class="qsub">No LLM key on this deployment — the brief still works; "Ask the copilot" needs GEMINI_API_KEY in claimdesk/.env.</p>`}`;
  } catch (e) {
    out.innerHTML = `<p class="qsub">${esc(e.message)}</p>`;
  }
}

async function runCopilot() {
  const out = $("copilot-out");
  if (!copilotBrief) await loadCopilotBrief();
  if (!copilotBrief) return;
  out.insertAdjacentHTML("beforeend", `<p class="qsub" id="copilot-thinking">Reading the case file and drafting a recommendation…</p>`);
  try {
    const resp = await api(`/api/agent/copilot/${currentDetailId}/recommend`, { method: "POST", body: {} });
    renderRecommendation(resp.recommendation);
  } catch (e) {
    $("copilot-thinking")?.remove();
    out.insertAdjacentHTML("beforeend", `<p class="qsub">${esc(e.message)}</p>`);
  }
}

function renderRecommendation(rec) {
  $("copilot-thinking")?.remove();
  const out = $("copilot-out");
  const ok = rec.status_allowed && rec.recommended_status;
  const bullets = (arr) => (arr || []).map((x) => `<li>${esc(x)}</li>`).join("");
  out.insertAdjacentHTML("beforeend", `
    <div class="copilot-card">
      <div class="copilot-head">
        Recommends: <strong>${ok ? esc(rec.recommended_status) : "no valid status (see note)"}</strong>
        ${ok ? "" : `<span class="qsub"> — the model's suggestion wasn't an allowed move from here, so it's withheld. Judge it yourself below.</span>`}
        <span class="qsub"> · ${esc(rec.model || "")} · ${esc((rec.generated_at || "").replace("T", " ").slice(0, 16))}</span>
      </div>
      ${rec.reasons.length ? `<ul class="copilot-list">${bullets(rec.reasons)}</ul>` : ""}
      ${rec.clause_references.length ? `<p class="qsub">Cited: ${rec.clause_references.map((c) => esc(c)).join(" · ")}</p>` : ""}
      ${rec.risk_notes.length ? `<div class="copilot-risk"><b>Double-check:</b><ul class="copilot-list">${bullets(rec.risk_notes)}</ul></div>` : ""}
      ${rec.customer_message ? `
        <div class="copilot-msg">
          <div class="qsub">Draft message for the customer (editable):</div>
          <textarea id="copilot-msg" rows="4">${esc(rec.customer_message)}</textarea>
        </div>` : ""}
      <div class="copilot-actions">
        ${ok ? `<button class="btn btn-primary" id="copilot-apply" type="button">Apply “${esc(rec.recommended_status)}” to the form</button>` : ""}
        <button class="btn" id="copilot-reject" type="button">Reject suggestion (note it)</button>
      </div>
      <p class="qsub">Applying only fills the status/reason boxes above — you still press Save status. Nothing the copilot does skips the audit trail.</p>
    </div>`);

  const apply = $("copilot-apply");
  if (apply) apply.onclick = () => {
    $("a-status").value = rec.recommended_status;
    const msg = $("copilot-msg") ? $("copilot-msg").value.trim() : "";
    $("a-reason").value = msg || `[copilot ${rec.generated_at}] recommended ${rec.recommended_status}`;
    toast(`Copilot draft loaded into the form — review and press Save status.`, false);
  };
  $("copilot-reject").onclick = async () => {
    try {
      await api(`/api/claims/${currentDetailId}/notes`, {
        method: "POST",
        body: { text: `Copilot suggestion REJECTED by officer. It recommended: ${
          rec.recommended_status || "(no valid status)"}. Reasons were: ${
          (rec.reasons || []).join(" | ") || "—"}.`, author: "Ops (copilot audit)" } });
      toast("Rejection noted on the claim's internal notes.", false);
      renderDetail(currentDetail);
    } catch (e) { toast(e.message); }
  };
}

async function sendGarageRequest() {
  const garageId = $("a-garage").value;
  if (!garageId) { toast("Pick a garage first."); return; }
  try {
    currentDetail = await api(`/api/claims/${currentDetailId}/garage-request`, {
      method: "POST",
      body: { garage_id: garageId, note: $("a-garage-note").value.trim(), actor: "ops" },
    });
    toast("Sent for a garage estimate — the workshop sees it in their portal now.", false);
    renderDetail(currentDetail);
    loadQueue();
  } catch (e) {
    toast(e.message);
  }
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
  try {
    [window.META, window.GARAGES] = await Promise.all([
      api("/api/meta"),
      fetch(API + "/api/garages").then((r) => r.json()).then((d) => d.garages),
    ]);
    $("f-status").innerHTML =
      `<option value="">All statuses</option>` +
      window.META.statuses.map((s) => `<option value="${esc(s)}">${s.replaceAll("_", " ")}</option>`).join("");
  } catch (e) {
    $("queue").innerHTML = `<p class="empty">${esc(e.message)}</p>`;
    return;
  }
  loadQueue();
})();
