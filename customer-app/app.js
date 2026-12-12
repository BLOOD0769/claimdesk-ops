/* ClaimDesk customer app.
   Talks to the backend on :8000 only. Everything is plain JS on purpose:
   no build step, nothing to break on judging day. */

const API = "http://localhost:8000";
const $ = (id) => document.getElementById(id);

const DOC_LABELS = {
  RC: "Registration certificate (RC)",
  DRIVING_LICENCE: "Driving licence",
  REPAIR_ESTIMATE: "Repair estimate from the garage",
  PHOTOS: "Photos of the damage",
  FIR: "FIR copy (for theft)",
  BOTH_KEYS: "Both car keys (for theft)",
};

// "What happens next" copy, one per status. Written for a person who
// has never filed a claim before.
const NEXT_STEPS = {
  SUBMITTED: "Your claim is in the queue. A claims officer will check the details — any update will appear here, so check back whenever you like.",
  DOCS_PENDING: "We're missing a few documents (listed above). Once they're in, the review can start.",
  MANUAL_REVIEW: "A claims officer is reviewing your claim right now.",
  SENIOR_REVIEW: "A senior officer is on it — larger or more complex claims get an extra pair of eyes.",
  CUSTOMER_CONFIRMATION_PENDING: "We need your decision: the payout would be smaller than the No-Claim Bonus you'd lose at renewal. Your options are on the way.",
  FAST_TRACK_APPROVED: "Approved! Repairs can start at your network garage — cashless, you don't pay upfront.",
  APPROVED: "Approved. The garage can go ahead; the bill is settled with us directly.",
  REJECT_RECOMMENDED: "A reviewer has recommended rejection, but nothing is final until a senior human confirms. You'll hear from us either way.",
  REJECTED: "This claim was rejected after human review. The reason is in the timeline below.",
  SETTLED: "All done — the payment has been made.",
  AUTO_CLOSED: "Closed automatically after repeated reminders. Contact support if you'd like it reopened.",
};

const state = {
  step: 1,
  policy: null,
  garages: [],
  claimType: null,
  garageId: null,
  docs: new Set(),
  estimateLines: [],
  meta: null,
};

/* ---------------- tiny helpers ---------------- */

async function api(path, options = {}) {
  const opts = { headers: { "Content-Type": "application/json" }, ...options };
  if (opts.body && typeof opts.body !== "string") opts.body = JSON.stringify(opts.body);
  let resp;
  try {
    resp = await fetch(API + path, opts);
  } catch {
    throw new Error("Can't reach the ClaimDesk service. Is the backend running on port 8000?");
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error?.message || "Something went wrong. Please try again.");
  return data;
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

function fmtINR(n) {
  return "₹" + Number(n).toLocaleString("en-IN");
}
function fmtWhen(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/* ---------------- tabs ---------------- */

$("tab-file").onclick = () => switchTab("file");
$("tab-track").onclick = () => switchTab("track");

function switchTab(which) {
  $("view-file").hidden = which !== "file";
  $("view-track").hidden = which !== "track";
  $("tab-file").classList.toggle("active", which === "file");
  $("tab-track").classList.toggle("active", which === "track");
  if (which === "track") $("track-id").focus();
}

/* ---------------- wizard navigation ---------------- */

const STEP_NAMES = ["policy", "incident", "garage", "docs"];

function gotoStep(n) {
  state.step = n;
  for (let i = 1; i <= 4; i++) {
    $("pane-" + i).hidden = i !== n;
    const li = document.querySelector(`.step[data-step="${i}"]`);
    li.classList.toggle("active", i === n);
    li.classList.toggle("done", i < n);
  }
  $("btn-back").disabled = n === 1;
  $("btn-next").hidden = n === 4;
  $("btn-submit").hidden = n !== 4;
  $("success-card").hidden = true;
  document.querySelector(".card").hidden = false;
  if (n === 3) renderGarages();
}

function validateStep(n) {
  if (n === 1 && !state.policy) {
    toast("Please check your policy first — we need to confirm it's the right one.");
    return false;
  }
  if (n === 2) {
    if (!state.claimType) { toast("Pick the claim type that best matches."); return false; }
    if (!$("f-incident-date").value) { toast("When did it happen? We need the incident date."); return false; }
    if (!$("f-description").value.trim()) { toast("A sentence about what happened helps us a lot."); return false; }
  }
  if (n === 3 && !state.garageId) {
    toast("Pick the garage where the car will go.");
    return false;
  }
  return true;
}

$("btn-back").onclick = () => state.step > 1 && gotoStep(state.step - 1);
$("btn-next").onclick = () => {
  if (validateStep(state.step)) {
    if (state.step === 2) renderDocsChecklist();
    gotoStep(state.step + 1);
  }
};

/* ---------------- step 1: policy ---------------- */

$("btn-check-policy").onclick = async () => {
  const policyNo = $("f-policy-no").value.trim();
  const regNo = $("f-reg-no").value.trim();
  if (!policyNo || !regNo) {
    toast("Enter both your policy number and vehicle registration.");
    return;
  }
  try {
    const data = await api(`/api/policies?policy_no=${encodeURIComponent(policyNo)}&reg_no=${encodeURIComponent(regNo)}`);
    state.policy = data.policy;
    const p = data.policy;
    $("policy-card").hidden = false;
    $("policy-card").innerHTML = `
      <div class="name">✓ ${p.holder_first_name}'s ${p.make_model}</div>
      <div class="meta">Policy ${p.policy_no} · ${p.reg_no} · IDV ${fmtINR(p.idv_inr)}</div>
      <div class="meta">Covered ${p.start_date} to ${p.end_date}${p.zero_dep_addon ? " · zero-depreciation add-on" : ""}</div>`;
  } catch (e) {
    state.policy = null;
    $("policy-card").hidden = true;
    toast(e.message);
  }
};

/* ---------------- step 2: incident ---------------- */

document.querySelectorAll(".type-card").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".type-card").forEach((b) => b.classList.remove("selected"));
    btn.classList.add("selected");
    state.claimType = btn.dataset.type;
    state.docs.clear(); // doc list depends on claim type; start fresh
  };
});

/* ---------------- step 3: garages ---------------- */

$("garage-city-filter").oninput = renderGarages;

function renderGarages() {
  const filter = $("garage-city-filter").value.trim().toLowerCase();
  const list = state.garages.filter(
    (g) => !filter || g.city.toLowerCase().includes(filter) || g.name.toLowerCase().includes(filter)
  );
  const el = $("garage-list");
  if (!list.length) {
    el.innerHTML = `<p class="empty">No garages match "${filter}". Clear the filter to see all of them.</p>`;
    return;
  }
  el.innerHTML = list.map((g) => `
    <div class="garage ${state.garageId === g.garage_id ? "selected" : ""}" data-id="${g.garage_id}" role="button" tabindex="0">
      <div>
        <div class="g-name">${g.name}</div>
        <div class="g-city">${g.city}</div>
      </div>
      <span class="chip ${g.network ? "chip-network" : "chip-out"}">${g.network ? "Cashless" : "Pay & reimburse"}</span>
    </div>`).join("");
  el.querySelectorAll(".garage").forEach((node) => {
    node.onclick = () => { state.garageId = node.dataset.id; renderGarages(); };
  });
}

/* ---------------- step 4: docs + estimate ---------------- */

function renderDocsChecklist() {
  const required = state.meta.required_documents[state.claimType] || [];
  $("docs-checklist").innerHTML = required.map((doc) => `
    <label class="doc-row check">
      <input type="checkbox" data-doc="${doc}" ${state.docs.has(doc) ? "checked" : ""}>
      <span>${DOC_LABELS[doc] || doc}</span>
    </label>`).join("");
  $("docs-checklist").querySelectorAll("input").forEach((cb) => {
    cb.onchange = () => {
      if (cb.checked) state.docs.add(cb.dataset.doc); else state.docs.delete(cb.dataset.doc);
    };
  });
  renderEstimateLines();
}

$("btn-add-line").onclick = () => {
  state.estimateLines.push({ item: "", part_type: "plastic", amount_inr: "" });
  renderEstimateLines();
};

function renderEstimateLines() {
  const wrap = $("estimate-lines");
  if (!state.estimateLines.length) {
    wrap.innerHTML = `<p class="hint" style="margin-top:8px">No lines yet — add what the garage quoted, or tick "my garage will send the estimate later".</p>`;
    return;
  }
  wrap.innerHTML = state.estimateLines.map((line, i) => `
    <div class="est-line">
      <input type="text" placeholder="e.g. Rear bumper" data-i="${i}" data-k="item" value="${line.item}">
      <select data-i="${i}" data-k="part_type">
        ${state.meta.part_types.map((pt) => `<option value="${pt}" ${pt === line.part_type ? "selected" : ""}>${pt}</option>`).join("")}
      </select>
      <input type="number" min="0" placeholder="₹ amount" data-i="${i}" data-k="amount_inr" value="${line.amount_inr}">
      <button class="est-remove" type="button" data-i="${i}" title="Remove line">×</button>
    </div>`).join("");
  wrap.querySelectorAll("input, select").forEach((el) => {
    el.oninput = () => {
      state.estimateLines[+el.dataset.i][el.dataset.k] =
        el.dataset.k === "amount_inr" ? el.value : el.value;
    };
  });
  wrap.querySelectorAll(".est-remove").forEach((btn) => {
    btn.onclick = () => {
      state.estimateLines.splice(+btn.dataset.i, 1);
      renderEstimateLines();
    };
  });
}

/* ---------------- submit ---------------- */

$("btn-submit").onclick = async () => {
  const garageEstimate = $("f-garage-estimate").checked;
  const lines = garageEstimate ? [] : state.estimateLines.filter(
    (l) => l.item.trim() && l.part_type && Number(l.amount_inr) > 0
  );
  if (!garageEstimate && !lines.length) {
    toast("Add at least one repair line, or tick that the garage will send the estimate.");
    return;
  }

  const body = {
    policy_no: state.policy.policy_no,
    claim_type: state.claimType,
    incident_date: $("f-incident-date").value,
    reported_at: new Date().toISOString().slice(0, 19),
    garage_id: state.garageId,
    description: $("f-description").value.trim(),
    declarations: {
      driver_had_valid_licence: $("f-licence").checked,
      alcohol_involved: !$("f-no-alcohol").checked,
      commercial_use: !$("f-not-commercial").checked,
      cause: $("f-cause").value,
    },
    documents_submitted: [...state.docs],
    estimate: lines.map((l) => ({
      item: l.item.trim(),
      part_type: l.part_type,
      amount_inr: Number(l.amount_inr),
    })),
  };

  try {
    const resp = await api("/api/claims", { method: "POST", body });
    showSuccess(resp);
  } catch (e) {
    toast(e.message);
  }
};

function showSuccess(resp) {
  document.querySelector(".card").hidden = true;
  document.querySelector(".steps").hidden = true;
  $("success-card").hidden = false;
  $("success-claim-id").textContent = resp.claim_id;
  $("success-next").textContent =
    resp.missing_documents.length
      ? `Next: send us ${resp.missing_documents.map((d) => DOC_LABELS[d] || d).join(", ")}. Track the claim to see exactly what's pending.`
      : "Next: our team reviews the claim. You'll see every update on the tracker.";
  $("btn-track-now").onclick = () => {
    switchTab("track");
    $("track-id").value = resp.claim_id;
    $("track-form").requestSubmit();
  };
}

/* ---------------- track ---------------- */

$("track-form").onsubmit = async (e) => {
  e.preventDefault();
  const id = $("track-id").value.trim().toUpperCase();
  if (!id) { toast("Enter your claim ID, e.g. CL-0117."); return; }
  await renderTrack(id);
};

async function renderTrack(id, msg) {
  const el = $("track-result");
  try {
    const d = await api(`/api/claims/${encodeURIComponent(id)}`);
    const c = d.claim;
    const missing = d.missing_documents;

    el.innerHTML = `
      <div class="card">
        <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">
          <div>
            <div style="font-weight:700;font-size:17px">${c.claim_id} · ${c.claim_type} claim</div>
            <div class="hint" style="margin:2px 0 0">${d.policy.make_model} · ${d.policy.reg_no} · incident on ${c.incident_date}</div>
          </div>
          <span class="status-chip st-${c.status}">${c.status.replaceAll("_", " ")}</span>
        </div>

        ${missing.length ? `
          <div class="needed" style="margin-top:16px">
            <h4>We need something from you</h4>
            <div>Please send these documents when you can:</div>
            <ul>${missing.map((m) => `<li>${DOC_LABELS[m] || m}
              <button class="btn btn-ghost" style="padding:3px 10px;font-size:12px;margin-left:8px"
                data-doc="${m}">I have this</button></li>`).join("")}</ul>
          </div>` : `
          <div class="needed ok" style="margin-top:16px">
            <h4>Nothing needed from you right now</h4>
            <div>You're all caught up — we'll keep you posted here.</div>
          </div>`}

        <div class="next-steps">
          <h4>What happens next</h4>
          <div>${NEXT_STEPS[c.status] || "Our team is looking at your claim."}</div>
        </div>

        <h3 style="margin-top:18px">Your claim's journey</h3>
        <ul class="timeline">
          ${d.events.slice().reverse().map((ev) => {
            // Customer-friendly wording: internal jargon never leaks here.
            let what = ev.detail || ev.action.replaceAll("_", " ").toLowerCase();
            if (ev.action === "NOTE_ADDED") what = "Update from the claims team";
            if (ev.action === "DOCS_ADDED") what = "You sent: " + what.replace(/^Submitted: /, "");
            if (ev.action === "STATUS_CHANGED") what = what.replace(/^Status changed from /, "Moved from ");
            return `
            <li class="tl-item">
              <div class="tl-when">${fmtWhen(ev.at)} · by ${ev.actor === "ops" ? "the claims team" : ev.actor}</div>
              <div class="tl-what">${what}</div>
            </li>`;
          }).join("")}
        </ul>
      </div>`;

    el.querySelectorAll("button[data-doc]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api(`/api/claims/${id}/documents`, { method: "POST", body: { documents: [btn.dataset.doc] } });
          toast("Marked as received — thank you!", false);
          await renderTrack(id);
        } catch (e2) { toast(e2.message); }
      };
    });
    if (msg) toast(msg, false);
  } catch (e) {
    el.innerHTML = `<div class="card"><p class="empty">We couldn't find claim ${id}.<br>
      Double-check the ID from your confirmation email — it looks like <strong>CL-0117</strong>.</p></div>`;
  }
}

/* ---------------- boot ---------------- */

(async function boot() {
  try {
    state.meta = await api("/api/meta");
  } catch (e) {
    toast(e.message);
    return;
  }
  try {
    const g = await api("/api/garages");
    state.garages = g.garages;
  } catch (e) {
    toast(e.message);
  }
  gotoStep(1);
})();
