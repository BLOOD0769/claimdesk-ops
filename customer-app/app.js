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
  GARAGE_ESTIMATE_PENDING: "Your car is with the workshop for a detailed repair estimate. As soon as they send their prices, we finalise your payout and deductibles.",
  CUSTOMER_CONFIRMATION_PENDING: "We need your decision: the payout would be smaller than the No-Claim Bonus you'd lose at renewal. Your options are on the way.",
  FAST_TRACK_APPROVED: "Approved! Repairs can start at your network garage — cashless, you don't pay upfront.",
  APPROVED: "Approved. The garage can go ahead; the bill is settled with us directly.",
  REJECT_RECOMMENDED: "A reviewer has recommended rejection, but nothing is final until a senior human confirms. You'll hear from us either way.",
  REJECTED: "This claim was rejected after human review. The reason is in the timeline below.",
  SETTLED: "All done — the payment has been made.",
  AUTO_CLOSED: "Closed automatically after repeated reminders. Contact support if you'd like it reopened.",
  WITHDRAWN: "You withdrew this claim — your No-Claim Bonus stays intact. You can file again anytime if you change your mind.",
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

// Escape user-controlled text before it touches innerHTML. Anything a
// customer (or the contract API) can store — names, descriptions, claim
// IDs, item names, notes, reasons — goes through this. Without it, a
// filed claim like <img src=x onerror=...> would execute in whatever
// browser renders it: the customer's, or the ops team's.
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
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
$("tab-chat").onclick = () => switchTab("chat");

function switchTab(which) {
  $("view-file").hidden = which !== "file";
  $("view-track").hidden = which !== "track";
  $("view-chat").hidden = which !== "chat";
  $("tab-file").classList.toggle("active", which === "file");
  $("tab-track").classList.toggle("active", which === "track");
  $("tab-chat").classList.toggle("active", which === "chat");
  if (which === "chat" && !$("chat-log").children.length) greet();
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
    $("policy-card").className = "confirm-card";
    $("policy-card").hidden = false;
    $("policy-card").innerHTML = `
      <div class="name">✓ ${esc(p.holder_first_name)}'s ${esc(p.make_model)}</div>
      <div class="meta">Policy ${esc(p.policy_no)} · ${esc(p.reg_no)} · IDV ${fmtINR(p.idv_inr)}</div>
      <div class="meta">Covered ${esc(p.start_date)} to ${esc(p.end_date)}${p.zero_dep_addon ? " · zero-depreciation add-on" : ""}</div>`;
  } catch (e) {
    state.policy = null;
    // A 404 here is usually a typo — but it's also the first moment an
    // unregistered person realises claims need a policy. Say both.
    $("policy-card").className = "confirm-card lookup-error";
    $("policy-card").hidden = false;
    $("policy-card").innerHTML = `
      <div class="lookup-help">
        <h4>We couldn't find that policy</h4>
        <p><strong>Double-check for typos</strong> — the policy number and registration must match your policy document exactly (try removing spaces).</p>
        <p><strong>New to us?</strong> You can only file a claim if you've already purchased a policy from us. Your vehicle is registered at the time of policy purchase — that's the record this check looks for. If you haven't bought a policy yet, contact us or your agent to buy one first, then come right back.</p>
      </div>`;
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

async function renderGarages() {
  // Lazy self-heal: if boot's garages fetch raced the backend (fresh
  // start, slow disk), retry here instead of showing a dead loader.
  if (!state.garages.length) {
    try { state.garages = (await api("/api/garages")).garages; } catch {}
  }
  const filter = $("garage-city-filter").value.trim().toLowerCase();
  const list = state.garages.filter(
    (g) => !filter || g.city.toLowerCase().includes(filter) || g.name.toLowerCase().includes(filter)
  );
  const el = $("garage-list");
  if (!list.length) {
    el.innerHTML = filter
      ? `<p class="empty">No garages match "${filter}". Clear the filter to see all of them.</p>`
      : `<p class="empty">Couldn't load the garage list — check your connection and try again.</p>`;
    return;
  }
  el.innerHTML = list.map((g) => `
    <div class="garage ${state.garageId === g.garage_id ? "selected" : ""}" data-id="${esc(g.garage_id)}" role="button" tabindex="0">
      <div>
        <div class="g-name">${esc(g.name)}</div>
        <div class="g-city">${esc(g.city)}</div>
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
      <input type="checkbox" data-doc="${esc(doc)}" ${state.docs.has(doc) ? "checked" : ""}>
      <span>${esc(DOC_LABELS[doc] || doc)}</span>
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
      <input type="text" placeholder="e.g. Rear bumper" data-i="${i}" data-k="item" value="${esc(line.item)}">
      <select data-i="${i}" data-k="part_type">
        ${state.meta.part_types.map((pt) => `<option value="${pt}" ${pt === line.part_type ? "selected" : ""}>${pt}</option>`).join("")}
      </select>
      <input type="number" min="0" placeholder="₹ amount" data-i="${i}" data-k="amount_inr" value="${esc(line.amount_inr)}">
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

/* ---------------- damage photo (optional, nagged) ---------------- */

const PHOTO_MAX = 5 * 1024 * 1024;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
let photoFile = null;
let photoUrl = null;

// Identity documents (licence, RC) ride the same validation but post
// with kind=driving_licence / rc — the server shows those to the OFFICER
// only, never to the workshop.
const DOC_PHOTO_KINDS = [
  { btn: "btn-dl-photo", input: "f-dl-photo", status: "dl-photo-status",
    preview: "dl-photo-preview", kind: "driving_licence", label: "Licence",
    done: "Licence photo attached ✓ — the claims officer can verify it; the workshop never sees identity documents.",
    empty: "Optional — helps the officer verify the driver instantly." },
  { btn: "btn-rc-photo", input: "f-rc-photo", status: "rc-photo-status",
    preview: "rc-photo-preview", kind: "rc", label: "RC",
    done: "RC photo attached ✓ — vehicle details verified by the officer; the workshop never sees identity documents.",
    empty: "Optional — proves the vehicle details in one tap." },
];
const docPhotoFiles = {};   // kind -> File
const docPhotoUrls = {};    // kind -> objectURL

$("btn-photo").onclick = () => $("f-photo").click();
$("f-photo").onchange = () => {
  const f = $("f-photo").files[0];
  if (!f) return;
  if (!PHOTO_TYPES.includes(f.type)) {
    toast("Please pick a JPEG, PNG, WebP or GIF photo.");
    $("f-photo").value = "";
    return;
  }
  if (f.size > PHOTO_MAX) {
    toast("That photo is over 5 MB — pick a smaller one.");
    $("f-photo").value = "";
    return;
  }
  photoFile = f;
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photoUrl = URL.createObjectURL(f);
  $("photo-preview").src = photoUrl;
  $("photo-preview").hidden = false;
  $("photo-status").textContent = `${f.name} attached ✓ — it goes to the reviewer and the workshop with your claim.`;
  $("btn-photo").textContent = "📷 Change photo";
};

for (const spec of DOC_PHOTO_KINDS) {
  $(spec.btn).onclick = () => $(spec.input).click();
  $(spec.input).onchange = () => {
    const f = $(spec.input).files[0];
    if (!f) return;
    if (!PHOTO_TYPES.includes(f.type)) {
      toast("Please pick a JPEG, PNG, WebP or GIF photo.");
      $(spec.input).value = "";
      return;
    }
    if (f.size > PHOTO_MAX) {
      toast("That photo is over 5 MB — pick a smaller one.");
      $(spec.input).value = "";
      return;
    }
    docPhotoFiles[spec.kind] = f;
    if (docPhotoUrls[spec.kind]) URL.revokeObjectURL(docPhotoUrls[spec.kind]);
    docPhotoUrls[spec.kind] = URL.createObjectURL(f);
    $(spec.preview).src = docPhotoUrls[spec.kind];
    $(spec.preview).hidden = false;
    $(spec.status).textContent = `${f.name} attached ✓`;
    $(spec.btn).textContent = `🪪 Change ${spec.label.toLowerCase()} photo`;
  };
}

function resetDocPhotos() {
  for (const spec of DOC_PHOTO_KINDS) {
    docPhotoFiles[spec.kind] = null;
    if (docPhotoUrls[spec.kind]) { URL.revokeObjectURL(docPhotoUrls[spec.kind]); docPhotoUrls[spec.kind] = null; }
    $(spec.preview).hidden = true;
    $(spec.input).value = "";
    $(spec.status).textContent = spec.empty;
    $(spec.btn).textContent = spec.kind === "rc" ? "🚗 Add RC photo" : "🪪 Add licence photo";
  }
}

/* ---------------- submit ---------------- */

$("btn-submit").onclick = async () => {
  // Lines are always submitted when typed — even if "my garage will send
  // the estimate later" is ticked. They are the customer's own numbers:
  // the workshop's form prefills from them, and throwing them away forced
  // the garage to retype every part name. The checkbox only means "I have
  // no estimate at all" (it satisfies the submit requirement when the
  // line list is empty).
  const garageEstimate = $("f-garage-estimate").checked;
  const lines = state.estimateLines.filter(
    (l) => l.item.trim() && l.part_type && Number(l.amount_inr) > 0
  );
  if (!lines.length && !garageEstimate) {
    toast("Add at least one repair line, or tick that the garage will send the estimate.");
    return;
  }

  const body = {
    policy_no: state.policy.policy_no,
    // Verified at the wizard's first step, re-verified server-side: a
    // matching registration proves the filer saw the policy documents.
    reg_no: state.policy.reg_no,
    claim_type: state.claimType,
    incident_date: $("f-incident-date").value,
    // reported_at is stamped by the backend (server clock) -- a report
    // can't be backdated from the client.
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
    // Photos (if picked) ride along after the claim exists — a failed
    // upload never blocks the filing, we just say so. The damage photo
    // goes to reviewer + workshop; licence/RC photos are for the
    // officer's verification only (enforced server-side).
    let photoNote = "";
    const uploadPhoto = async (file, kind) => {
      const pr = await fetch(`${API}/api/claims/${encodeURIComponent(resp.claim_id)}/photo?filename=${encodeURIComponent(file.name)}&kind=${kind}`, {
        method: "POST",
        headers: { "Content-Type": file.type },
        body: file,
      });
      if (!pr.ok) throw new Error((await pr.json()).error?.message || "upload failed");
    };
    if (photoFile) {
      try {
        await uploadPhoto(photoFile, "damage");
        photoNote = " Your damage photo is attached — the reviewer and the workshop can see it.";
      } catch (pe) {
        photoNote = ` (Damage photo couldn't be attached: ${pe.message}. You can track the claim regardless.)`;
      }
    }
    let docNote = "";
    for (const spec of DOC_PHOTO_KINDS) {
      const file = docPhotoFiles[spec.kind];
      if (!file) continue;
      try {
        await uploadPhoto(file, spec.kind);
        docNote += ` ${spec.label} photo attached for the officer's verification.`;
      } catch (pe) {
        docNote += ` (${spec.label} photo couldn't be attached: ${pe.message}.)`;
      }
    }
    // Pull the customer-safe view (two-factor: we know both values) so
    // the success screen can show the payout estimate straight away.
    let detail = null;
    try {
      detail = await api(`/api/customer/claims/${encodeURIComponent(resp.claim_id)}?policy_no=${encodeURIComponent(state.policy.policy_no)}`);
    } catch {}
    showSuccess(resp, detail, photoNote, docNote);
  } catch (e) {
    toast(e.message);
  }
};

function showSuccess(resp, detail, photoNote = "", docNote = "") {
  document.querySelector(".card").hidden = true;
  document.querySelector(".steps").hidden = true;
  $("success-card").hidden = false;
  $("success-claim-id").textContent = resp.claim_id;
  const payout = detail && detail.estimated_payable_inr != null
    ? ` Your estimated payout is <strong>${fmtINR(detail.estimated_payable_inr)}</strong> — the track view shows exactly how we got there.`
    : "";
  // The engine has already triaged the claim by now, so speak the
  // outcome, not a generic "we'll review it".
  let next;
  if (resp.status === "FAST_TRACK_APPROVED") {
    next = `Good news — your claim is already <strong>approved</strong>. Repairs can start at your network garage, cashless.${payout}`;
  } else if (resp.missing_documents.length) {
    next = `Next: send us ${resp.missing_documents.map((d) => DOC_LABELS[d] || d).join(", ")}.${payout}`;
  } else if (resp.status === "CUSTOMER_CONFIRMATION_PENDING") {
    next = `Before we go ahead, one decision is yours: the payout is smaller than the No-Claim Bonus you'd lose at renewal.${payout}`;
  } else {
    next = `Next: our team reviews the claim. You'll see every update on the tracker.${payout}`;
  }
  $("success-next").innerHTML = next + photoNote + docNote;
  // The photos (if any) were consumed with this filing — reset the
  // pickers for the next claim.
  photoFile = null;
  if (photoUrl) { URL.revokeObjectURL(photoUrl); photoUrl = null; }
  $("photo-preview").hidden = true;
  $("f-photo").value = "";
  $("photo-status").textContent = "Optional, but a clear photo of the damage helps the reviewer and the workshop price it right.";
  $("btn-photo").textContent = "📷 Add photo";
  resetDocPhotos();
  $("btn-track-now").onclick = () => {
    switchTab("track");
    $("track-id").value = resp.claim_id;
    // Pre-fill the policy half of the two-factor check: the customer just
    // told us who they are, don't make them type it again.
    $("track-policy").value = state.policy.policy_no;
    $("track-form").requestSubmit();
  };
}

/* ---------------- track ---------------- */

$("track-form").onsubmit = async (e) => {
  e.preventDefault();
  const id = $("track-id").value.trim().toUpperCase();
  const policyNo = $("track-policy").value.trim().toUpperCase();
  if (!id || !policyNo) { toast("Enter both your claim ID and your policy number."); return; }
  await renderTrack(id, policyNo);
};

async function renderTrack(id, policyNo) {
  const el = $("track-result");
  try {
    // The customer app reads ONLY from /api/customer/claims/<id> — the
    // server's customer-safe view, verified with claim ID + policy
    // number. Notes and internal policy fields never reach this code.
    const d = await api(`/api/customer/claims/${encodeURIComponent(id)}?policy_no=${encodeURIComponent(policyNo)}`);
    const missing = d.missing_documents;
    const pb = d.payout_breakdown;

    // Payout estimate, in words a customer can act on. Once the claim is
    // approved or settled we speak of the actual payout, not an estimate.
    const APPROVED_LIKE = ["FAST_TRACK_APPROVED", "APPROVED", "SETTLED"];
    let payoutHtml = "";
    if (d.estimated_payable_inr != null) {
      const settled = APPROVED_LIKE.includes(d.status) && d.approved_amount_inr != null;
      const headline = settled
        ? `Your payout: ${fmtINR(d.approved_amount_inr)}`
        : `Estimated payout: ${fmtINR(d.estimated_payable_inr)}`;
      const note = settled
        ? "This claim is approved and settled for the amount above."
        : pb?.type === "theft"
          ? "For theft, the payout is your car's insured value minus the deductible."
          : pb?.zero_dep_applied
            ? "No depreciation applies — your policy's zero-depreciation add-on covers it."
            : "Each line is reduced by depreciation based on its material and your car's age.";
      const source = pb?.source === "garage_estimate"
        ? `The workshop priced the repair at ${fmtINR(pb.gross_estimate_inr)} — the deduction and deductible below come off that price. `
        : "";
      const sub = settled ? "" : " This is an estimate to help you plan — the final amount is confirmed after review.";
      const lineRows = (pb?.lines || []).map((l) => `
        <tr>
          <td>${esc(l.item)}</td>
          <td class="num">${fmtINR(l.amount_inr)}</td>
          <td class="num">${l.depreciation_percent ? "−" + l.depreciation_percent + "%" : "—"}</td>
          <td class="num">${fmtINR(l.payable_inr)}</td>
        </tr>`).join("");
      payoutHtml = `
        <div class="payout-card">
          <h4>${headline}</h4>
          <p class="payout-note">${source}${note}${sub}</p>
          ${pb && !settled ? `
          <details>
            <summary>How we get to that number</summary>
            <table class="payout-table">
              <thead><tr><th>Item</th><th class="num">Cost</th><th class="num">Depreciation</th><th class="num">We pay</th></tr></thead>
              <tbody>${lineRows}</tbody>
              <tfoot>
                ${pb.total_depreciation_inr ? `<tr><td colspan="3">Depreciation deducted</td><td class="num">− ${fmtINR(pb.total_depreciation_inr)}</td></tr>` : ""}
                <tr><td colspan="3">Deductible (you bear this per claim)</td><td class="num">− ${fmtINR(pb.deductible_inr)}</td></tr>
                <tr class="grand"><td colspan="3">Estimated payout</td><td class="num">${fmtINR(pb.estimated_payable_inr)}</td></tr>
              </tfoot>
            </table>
          </details>` : ""}
        </div>`;
    }

    const officerHtml = d.officer_reason ? `
      <div class="officer-note">
        <h4>From the claims team</h4>
        <div>${esc(d.officer_reason)}</div>
      </div>` : "";

    // The NCB advisory decision: the engine paused here because the
    // payout is smaller than the no-claim bonus the customer would
    // lose. The promise was "your options are on the way" — these ARE
    // the options, with the officer's numbers above.
    let decisionHtml = "";
    if (d.status === "CUSTOMER_CONFIRMATION_PENDING") {
      decisionHtml = `
        <div class="decision-card">
          <h4>Your call: claim the repair, or keep your discount?</h4>
          <p>Going ahead means we pay ${fmtINR(d.estimated_payable_inr || 0)} — and your
             <strong>No-Claim Bonus resets to zero</strong> at renewal, which can cost
             more than this repair. Withdrawing keeps your discount; you can always
             file again later.</p>
          <div class="decision-buttons">
            <button class="btn btn-primary" id="btn-accept-claim" type="button">Go ahead with my claim</button>
            <button class="btn" id="btn-withdraw-claim" type="button">I'll withdraw it</button>
          </div>
        </div>`;
    }

    el.innerHTML = `
      <div class="card">
        <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">
          <div>
            <div style="font-weight:700;font-size:17px">${esc(d.claim_id)} · ${esc(d.claim_type)} claim</div>
            <div class="hint" style="margin:2px 0 0">${esc(d.policy.make_model)} · ${esc(d.policy.reg_no)} · incident on ${esc(d.incident_date)}</div>
          </div>
          <span class="status-chip st-${esc(d.status)}">${esc(d.status.replaceAll("_", " "))}</span>
        </div>

        ${payoutHtml}
        ${officerHtml}
        ${decisionHtml}
        ${d.photo_attached ? `
        <div class="needed ok" style="margin-top:14px">
          <h4>Damage photo attached ✓</h4>
          <div>The reviewer and your workshop can see the photo you added.</div>
        </div>` : `
        <div class="needed" style="margin-top:14px">
          <h4>One thing that would help</h4>
          <div>Add a clear photo of the damage — it speeds up review and helps the workshop price the repair. Reply to any message from us with the photo and it lands on this claim.</div>
        </div>`}

        ${missing.length ? `
          <div class="needed" style="margin-top:16px">
            <h4>We need something from you</h4>
            <div>Please send these documents when you can:</div>
            <ul>${missing.map((m) => `<li>${esc(DOC_LABELS[m] || m)}
              <button class="btn btn-ghost" style="padding:3px 10px;font-size:12px;margin-left:8px"
                data-doc="${esc(m)}">I have this</button></li>`).join("")}</ul>
          </div>` : `
          <div class="needed ok" style="margin-top:16px">
            <h4>Nothing needed from you right now</h4>
            <div>You're all caught up — we'll keep you posted here.</div>
          </div>`}

        <div class="next-steps">
          <h4>What happens next</h4>
          <div>${NEXT_STEPS[d.status] || "Our team is looking at your claim."}</div>
        </div>

        <h3 style="margin-top:18px">Your claim's journey</h3>
        <ul class="timeline">
          ${d.timeline.slice().reverse().map((ev) => `
            <li class="tl-item">
              <div class="tl-when">${fmtWhen(ev.at)} · ${esc(ev.by)}</div>
              <div class="tl-what">${esc(ev.what)}</div>
            </li>`).join("")}
        </ul>
      </div>`;

    el.querySelectorAll("button[data-doc]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api(`/api/claims/${id}/documents`, {
            method: "POST",
            body: { documents: [btn.dataset.doc], policy_no: policyNo },
          });
          toast("Marked as received — thank you!", false);
          await renderTrack(id, policyNo);
        } catch (e2) { toast(e2.message); }
      };
    });
    const accept = $("btn-accept-claim");
    const withdraw = $("btn-withdraw-claim");
    if (accept) accept.onclick = async () => {
      try {
        const r = await api(`/api/customer/claims/${encodeURIComponent(id)}/confirmation`,
          { method: "POST", body: { policy_no: policyNo, decision: "proceed" } });
        toast(r.status === "FAST_TRACK_APPROVED"
          ? "Done — your claim is approved!" : "Thanks — we're on it.", false);
        await renderTrack(id, policyNo);
      } catch (e2) { toast(e2.message); }
    };
    if (withdraw) withdraw.onclick = async () => {
      try {
        await api(`/api/customer/claims/${encodeURIComponent(id)}/confirmation`,
          { method: "POST", body: { policy_no: policyNo, decision: "withdraw" } });
        toast("Your claim is withdrawn — your No-Claim Bonus stays intact.", false);
        await renderTrack(id, policyNo);
      } catch (e2) { toast(e2.message); }
    };
  } catch (e) {
    el.innerHTML = `<div class="card"><p class="empty">We couldn't find a claim for those details.<br>
      Check both the claim ID (it looks like <strong>CL-0117</strong>) and the policy number you filed under — we need both to protect your claim.</p></div>`;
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

/* ================= L3: chat filing assistant =================
   The assistant turns the customer's own words into a structured
   draft; the backend clamps every value against the real rules and
   the File button goes through the SAME endpoint as the wizard. */

const chat = { draft: null, garages: [], busy: false };

const CHAT_FIELD_LABELS = {
  policy_no: "your policy number (MP-XXXX)",
  claim_type: "what kind of loss it was",
  incident_date: "when it happened",
  garage_id: "which workshop will do the repair",
};

function greet() {
  addBubble(
    "Hi — sorry about the car trouble. Tell me what happened in your own words " +
    "(for example: \"last night someone hit my parked car, policy MP-1006\"), and I'll " +
    "turn it into a claim and ask for anything I'm missing.",
    "bot");
}

function addBubble(text, who) {
  const log = $("chat-log");
  const div = document.createElement("div");
  div.className = `bubble ${who}`;
  div.textContent = text;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

function addProblemChips(problems) {
  (problems || []).forEach((p) => addBubble(p, "bot warn"));
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtDate(d) {
  if (!d) return "";
  try {
    return new Date(d + "T00:00:00").toLocaleDateString("en-IN",
      { day: "numeric", month: "short", year: "numeric" });
  } catch {
    return d;
  }
}

const TYPE_LABELS = { accident: "Accident", theft: "Theft", flood: "Flood", glass: "Glass damage" };

function renderDraft() {
  const d = chat.draft;
  if (!d) return;
  $("chat-draft").hidden = false;
  const rows = [];
  if (d.policy_no) rows.push(["Policy", esc(d.policy_no)]);
  if (d.claim_type) rows.push(["Type", esc(TYPE_LABELS[d.claim_type] || d.claim_type)]);
  if (d.incident_date) rows.push(["When", esc(fmtDate(d.incident_date))]);
  const gname = d.garage_id
    ? ((chat.garages.find((g) => g.garage_id === d.garage_id) || {}).name || d.garage_id)
    : "";
  if (gname) rows.push(["Workshop", esc(gname)]);
  if (d.description) rows.push(["What happened", esc(d.description)]);
  (d.estimate || []).forEach((l, i) =>
    rows.push([i === 0 ? "Estimate" : "", `${esc(l.item)} — ₹${Number(l.amount_inr).toLocaleString("en-IN")}`]));
  if ((d.documents_submitted || []).length) {
    rows.push(["Docs you have", d.documents_submitted.map((x) => esc(DOC_LABELS[x] || x)).join(", ")]);
  }
  $("draft-kv").innerHTML = rows
    .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");

  // Quick-fix chips for the two structured picks — deterministic /set
  // calls, no LLM round-trip.
  const chips = [];
  if (!d.claim_type) {
    chips.push(["accident", "It was an accident"], ["theft", "My car was stolen"],
               ["flood", "Flood damage"], ["glass", "Glass only"]);
  }
  if (!d.garage_id) {
    (chat.garages || []).slice(0, 4).forEach((g) =>
      chips.push([`garage:${g.garage_id}`, `${g.name} (${g.city})`]));
  }
  $("draft-chips").innerHTML = chips
    .map(([val, label]) => `<button type="button" class="chip" data-set="${esc(val)}">${esc(label)}</button>`)
    .join("");
  $("draft-chips").hidden = !chips.length;
  $("btn-chat-file").hidden = !draftReady();
}

function draftReady() {
  return chat.draft && !(chat.missing || []).length;
}

async function chatPost(path, body) {
  const resp = await api(path, { method: "POST", body });
  chat.draft = resp.draft;
  chat.missing = resp.missing;
  chat.garages = resp.garage_options || chat.garages;
  renderDraft();
  return resp;
}

$("chat-form").onsubmit = async (e) => {
  e.preventDefault();
  if (chat.busy) return;
  const text = $("chat-input").value.trim();
  if (!text) return;
  $("chat-input").value = "";
  addBubble(text, "user");
  chat.busy = true;
  $("btn-chat-send").disabled = true;
  // No draft yet -> seed the policy from the wizard's state if known.
  const seed = chat.draft || (state.policy ? { policy_no: state.policy.policy_no } : {});
  try {
    const resp = await chatPost("/api/agent/filing/chat", { text, draft: seed });
    addBubble(resp.reply, "bot");
    addProblemChips(resp.problems);
    $("chat-success").hidden = true;
  } catch (e) {
    addBubble(e.message, "bot warn");
  } finally {
    chat.busy = false;
    $("btn-chat-send").disabled = false;
    $("chat-input").focus();
  }
};

$("draft-chips").onclick = async (e) => {
  const btn = e.target.closest(".chip");
  if (!btn || chat.busy) return;
  chat.busy = true;
  const val = btn.dataset.set;
  const patch = val.startsWith("garage:") ? { garage_id: val.slice(7) } : { claim_type: val };
  try {
    const resp = await chatPost("/api/agent/filing/set", { draft: chat.draft, patch });
    addBubble(resp.reply, "bot");
  } catch (e) {
    addBubble(e.message, "bot warn");
  } finally {
    chat.busy = false;
  }
};

$("btn-chat-file").onclick = async () => {
  if (chat.busy || !draftReady()) return;
  chat.busy = true;
  $("btn-chat-file").disabled = true;
  try {
    const resp = await api("/api/agent/filing/submit", { method: "POST", body: { draft: chat.draft } });
    // Same success contract as the wizard: real claim id + honest next steps.
    $("chat-success").hidden = false;
    $("chat-claim-id").textContent = resp.claim_id;
    const docs = (resp.missing_documents || []);
    $("chat-next").textContent =
      `Status: ${resp.status}.` + (docs.length
        ? ` Documents still needed: ${docs.map((d) => (DOC_LABELS[d] || d)).join(", ")}.`
        : " Nothing else is needed from you right now.");
    addBubble(`Filed! Your claim ID is ${resp.claim_id}. You can track it under Track a claim.`, "bot");
    // Reset the conversation for the next claim.
    chat.draft = null;
    chat.missing = null;
    $("chat-draft").hidden = true;
    $("btn-chat-file").hidden = true;
    state.lastClaim = resp;
  } catch (e) {
    addBubble(e.message, "bot warn");
  } finally {
    chat.busy = false;
    $("btn-chat-file").disabled = false;
  }
};

$("btn-chat-reset").onclick = () => {
  chat.draft = null;
  chat.missing = null;
  $("chat-log").innerHTML = "";
  $("chat-draft").hidden = true;
  $("chat-success").hidden = true;
  $("btn-chat-file").hidden = true;
  greet();
};

$("btn-chat-track").onclick = () => {
  switchTab("track");
  $("track-id").value = state.lastClaim ? state.lastClaim.claim_id : "";
  $("track-policy").value = chat.lastPolicy || (state.policy ? state.policy.policy_no : "");
  $("track-form").requestSubmit();
};
