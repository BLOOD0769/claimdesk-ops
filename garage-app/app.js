/* ClaimDesk garage portal — the workshop side of the estimate flow.
   The claims team sends verified claims here; the garage prices every
   damaged part at market rate; the engine turns those numbers into the
   customer's payout. Every user-visible string is escaped (esc()). */

const API = "http://localhost:8000";
const $ = (id) => document.getElementById(id);

let META = null;
let jobs = [];
let currentJobId = null;
let estimateLines = [];
let estimatePrefilled = false;
let currentGarageId = null;

/* ---------------- helpers ---------------- */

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
  toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

function fmtINR(n) { return "₹" + Number(n || 0).toLocaleString("en-IN"); }

function fmtWhen(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short" }) +
    ", " + d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
}

function sessionHeaders() {
  // Scoping only: which workshop's queue the backend should return.
  return { "X-Garage-Id": sessionStorage.garageId || currentGarageId || "" };
}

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
  if (!resp.ok) throw new Error(data.error?.message || "Request failed.");
  return data;
}

/* ---------------- workshop picker (demo: no sign-in) ---------------- */

function pickWorkshop(garageId) {
  currentGarageId = garageId;
  sessionStorage.garageId = garageId;
}

/* ---------------- job list ---------------- */

async function loadJobs() {
  const data = await api("/api/garage/jobs");
  jobs = data.jobs;
  $("gr-sub").textContent =
    `${data.garage.name} · ${data.garage.city} · ` +
    `${jobs.length} car${jobs.length === 1 ? "" : "s"} waiting`;
  renderJobs();
}

function renderJobs() {
  const el = $("jobs");
  if (!jobs.length) {
    el.innerHTML = `<p class="empty">No cars waiting for this workshop right now.
      Switch the workshop up top, or check back after the claims team sends
      an estimate request.</p>`;
    return;
  }
  el.innerHTML = jobs.map((j) => `
    <div class="job" data-id="${esc(j.claim_id)}" role="button" tabindex="0">
      <div class="job-top">
        <span class="jid">${esc(j.claim_id)}</span>
        <span class="chip">${esc(j.claim_type)}</span>
      </div>
      <div class="jcar">${esc(j.make_model)} · ${esc(j.reg_no)}</div>
      <div class="jmeta">${esc(j.holder_first_name)} · incident ${esc(j.incident_date)} ·
        sent ${fmtWhen(j.requested_at)}</div>
      <div class="jdesc">${esc(j.description || "No damage description given.")}</div>
      ${j.note ? `<div class="jnote"><b>Claims team:</b> ${esc(j.note)}</div>` : ""}
    </div>`).join("");
  el.querySelectorAll(".job").forEach((node) => {
    node.onclick = () => openJob(node.dataset.id);
  });
}

/* ---------------- job drawer + estimate form ---------------- */

function findJob(id) {
  return jobs.find((j) => j.claim_id === id);
}

async function openJob(id) {
  currentJobId = id;
  // Self-heal: a card clicked during a refresh (or from a stale tab) may
  // not be in the in-memory list — re-fetch once before giving up.
  if (!findJob(id)) {
    try { await loadJobs(); } catch { /* fall through to the check */ }
  }
  const j = findJob(id);
  if (!j) {
    currentJobId = null;
    toast("This job is no longer in your queue — the list was refreshed.");
    return;
  }
  // Prefill the estimate form from the customer's own claim: the workshop
  // verifies and corrects prices instead of retyping the damage report.
  // Jobs in the queue never carry a garage estimate yet (submitting one
  // moves the claim out of GARAGE_ESTIMATE_PENDING), so this is safe.
  estimatePrefilled = !!(j.customer_estimate && j.customer_estimate.length);
  estimateLines = estimatePrefilled
    ? j.customer_estimate.map((l) => ({
        item: l.item, part_type: l.part_type, amount_inr: l.amount_inr,
      }))
    : [{ item: "", part_type: "plastic", amount_inr: "" }];
  try {
    renderDrawer();
  } catch (e) {
    // Never leave the drawer on its static "Loading…" placeholder: if
    // rendering fails, say so INSIDE the drawer where it's visible.
    $("j-title").textContent = id;
    $("j-body").innerHTML = `<p class="empty">Couldn't render this job — ` +
      `reload the page and try again. (${esc(e.message)})</p>`;
  }
  $("backdrop").hidden = false;
  $("drawer").hidden = false;
}

function closeJob() {
  $("backdrop").hidden = true;
  $("drawer").hidden = true;
  currentJobId = null;
}

function renderDrawer() {
  const j = findJob(currentJobId);
  if (!j) return;
  $("j-title").textContent = j.claim_id;
  $("j-sub").textContent = `${j.make_model} · ${j.reg_no}`;

  const custLines = (j.customer_estimate || []).map((l) => `
    <tr><td>${esc(l.item)}</td><td>${esc(l.part_type)}</td>
        <td class="num">${fmtINR(l.amount_inr)}</td></tr>`).join("");

  $("j-body").innerHTML = `
    <div class="d-section">
      <h3>The car & the damage</h3>
      <dl class="kv">
        <dt>Customer</dt><dd>${esc(j.holder_first_name)}</dd>
        <dt>Vehicle</dt><dd>${esc(j.make_model)} · ${esc(j.reg_no)}</dd>
        <dt>First registered</dt><dd>${esc(j.first_registration_date)}</dd>
        <dt>Incident</dt><dd>${esc(j.incident_date)} · ${esc(j.claim_type)} claim</dd>
        <dt>Damage</dt><dd>${esc(j.description || "—")}</dd>
        ${j.note ? `<dt>Claims team</dt><dd>${esc(j.note)}</dd>` : ""}
      </dl>
      <div id="photo-slot"></div>
    </div>

    <div class="d-section">
      <h3>Customer's own estimate (for reference)</h3>
      ${j.customer_estimate && j.customer_estimate.length ? `
        <table class="kv" style="grid-template-columns:1fr auto">
          <tbody>${custLines}
            <tr><td style="font-weight:700">Their total</td>
                <td style="font-weight:700">${fmtINR(j.customer_estimate_total_inr)}</td></tr>
          </tbody>
        </table>` : `<p class="hint">No customer estimate lines.</p>`}
    </div>

    <div class="d-section">
      <h3>Your verified estimate</h3>
      <p class="hint" style="margin-bottom:10px">${estimatePrefilled
        ? `Lines are prefilled from <b>the customer's claim</b> — verify each price
           at today's market rate and correct anything off, then send. Depreciation
           and the deductible are applied by ClaimDesk's engine.`
        : `One line per part or job, priced at today's market rate. Depreciation and
           the deductible are applied by ClaimDesk's engine — you price the actual
           repair.`}</p>
      <div id="est-lines"></div>
      <button class="btn-ghost" id="btn-add-line" type="button">+ Add part / job</button>
      <div class="est-total"><span>Workshop total</span><span id="est-total">₹0</span></div>
      <div style="margin-top:12px">
        <textarea id="e-note" rows="2" placeholder="Note for the claims team (optional) — e.g. parts availability, extra damage found…"></textarea>
      </div>
      <button class="btn btn-primary" id="btn-submit-estimate" type="button"
              style="margin-top:12px;width:100%">Send estimate to ClaimDesk</button>
    </div>`;

  renderEstimateLines();
  loadJobPhoto(j);
  $("btn-add-line").onclick = () => {
    estimateLines.push({ item: "", part_type: "plastic", amount_inr: "" });
    renderEstimateLines();
  };
  $("btn-submit-estimate").onclick = submitEstimate;
}

/* Damage photo: <img> can't send the X-Garage-Id scoping header, so
   fetch the bytes and hand the <img> an object URL. */
async function loadJobPhoto(job) {
  const slot = document.getElementById("photo-slot");
  if (!slot || !job.photo) return;
  try {
    const r = await fetch(`${API}/api/claims/${encodeURIComponent(job.claim_id)}/photo`,
                          { headers: sessionHeaders() });
    if (!r.ok) return;
    const url = URL.createObjectURL(await r.blob());
    slot.innerHTML = `
      <div class="photo-row" style="margin-top:10px">
        <a href="${url}" target="_blank" title="Open full size">
          <img class="damage-photo" src="${url}" alt="Damage photo from the customer">
        </a>
        <span class="hint">Damage photo from the customer — price what you actually see.</span>
      </div>`;
  } catch { /* photo is a nice-to-have; never block the estimate on it */ }
}

function renderEstimateLines() {
  const wrap = $("est-lines");
  if (!wrap) return;
  wrap.innerHTML = estimateLines.map((line, i) => `
    <div class="est-line">
      <input type="text" placeholder="e.g. Front bumper" data-i="${i}" data-k="item" value="${esc(line.item)}">
      <select data-i="${i}" data-k="part_type">
        ${(META?.part_types || []).map((pt) =>
          `<option value="${esc(pt)}" ${pt === line.part_type ? "selected" : ""}>${esc(pt)}</option>`).join("")}
      </select>
      <input type="number" min="0" placeholder="₹ price" data-i="${i}" data-k="amount_inr" value="${esc(line.amount_inr)}">
      <button class="est-remove" type="button" data-i="${i}" title="Remove line">×</button>
    </div>`).join("");

  wrap.querySelectorAll("input, select").forEach((el) => {
    el.oninput = () => {
      estimateLines[Number(el.dataset.i)][el.dataset.k] = el.value;
      updateTotal();
    };
  });
  wrap.querySelectorAll(".est-remove").forEach((btn) => {
    btn.onclick = () => {
      estimateLines.splice(Number(btn.dataset.i), 1);
      if (!estimateLines.length) estimateLines.push({ item: "", part_type: "plastic", amount_inr: "" });
      renderEstimateLines();
    };
  });
  updateTotal();
}

function updateTotal() {
  const total = estimateLines.reduce(
    (sum, l) => sum + (Number(l.amount_inr) || 0), 0);
  const el = $("est-total");
  if (el) el.textContent = fmtINR(total);
}

async function submitEstimate() {
  const lines = estimateLines.map((l) => ({
    item: (l.item || "").trim(),
    part_type: l.part_type,
    amount_inr: Number(l.amount_inr) || 0,
  })).filter((l) => l.item || l.amount_inr);
  if (!lines.length) { toast("Add at least one part or job."); return; }
  const btn = $("btn-submit-estimate");
  btn.disabled = true;
  try {
    const r = await api(`/api/garage/jobs/${encodeURIComponent(currentJobId)}/estimate`, {
      method: "POST",
      body: { lines, note: $("e-note").value.trim() },
    });
    closeJob();
    toast(`Estimate sent — workshop total ${fmtINR(r.total_inr)}. The claims ` +
          `team takes it from here.`, false);
    await loadJobs();
  } catch (e) {
    btn.disabled = false;
    toast(e.message);
  }
}

/* ---------------- boot ---------------- */

$("btn-close").onclick = closeJob;
$("backdrop").onclick = closeJob;
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeJob(); });
$("btn-refresh").onclick = () => loadJobs().catch((e) => toast(e.message));

(async function boot() {
  // Workshop picker (public contract endpoint). Demo mode: no sign-in —
  // picking a workshop just scopes whose queue you view.
  let garages = [];
  try {
    [META, garages] = await Promise.all([
      api("/api/meta"),
      fetch(API + "/api/garages").then((r) => r.json()).then((d) => d.garages),
    ]);
    $("gr-picker").innerHTML = garages.map((g) =>
      `<option value="${esc(g.garage_id)}">${esc(g.name)} — ${esc(g.city)}${g.network ? " (cashless)" : ""}</option>`).join("");
  } catch (e) {
    $("jobs").innerHTML = `<p class="empty">${esc(e.message)}</p>`;
    return;
  }
  // Remember the last workshop viewed in this browser session; default
  // to the first so the portal lands straight in a queue.
  currentGarageId = sessionStorage.garageId ||
    (garages[0] && garages[0].garage_id) || "";
  if (currentGarageId) $("gr-picker").value = currentGarageId;
  $("gr-picker").onchange = () => {
    pickWorkshop($("gr-picker").value);
    closeJob();
    loadJobs().catch((e2) => toast(e2.message));
  };
  $("app").hidden = false;
  if (currentGarageId) await loadJobs().catch((e) => toast(e.message));
})();
