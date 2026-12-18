// Customer-facing reading of a claim: what happens next, where the money
// stands, and how far along the journey is. Pure functions of the
// customer-safe view — tested in tests/unit/journey.test.ts.
import type { CustomerClaim } from "../api/types";
import { docLabel, inr } from "../format";

export type PayoutKind =
  | "awaiting_pricing" // nobody has priced the repair yet
  | "with_workshop"    // the workshop is pricing it right now
  | "estimated"        // priced; waiting for an officer's approval
  | "approved"         // a human approved this amount
  | "paid"             // settled
  | "on_hold"          // under review with no payable number to show
  | "none";            // closed without a payout

export interface PayoutState {
  kind: PayoutKind;
  amount: number | null;
  headline: string;
  detail: string;
  /** Where the number comes from. */
  source: "workshop" | "your_estimate" | "insured_value" | null;
}

const CLOSED_NO_PAY = new Set(["REJECTED", "WITHDRAWN", "AUTO_CLOSED"]);

function priceSource(c: CustomerClaim): PayoutState["source"] {
  const pb = c.payout_breakdown;
  if (!pb) return null;
  if (pb.source === "garage_estimate") return "workshop";
  if (pb.type === "theft") return "insured_value";
  return (pb.gross_estimate_inr ?? 0) > 0 ? "your_estimate" : null;
}

export function payoutState(c: CustomerClaim): PayoutState {
  const source = priceSource(c);
  const priced = source !== null;
  const est = c.estimated_payable_inr ?? null;
  const approved = c.approved_amount_inr ?? null;

  if (CLOSED_NO_PAY.has(c.status)) {
    return { kind: "none", amount: null, source: null, headline: "No payout on this claim",
      detail: c.status === "WITHDRAWN" ? "You withdrew the claim, so your no-claim bonus is intact."
        : c.status === "AUTO_CLOSED" ? "The claim closed before the documents arrived."
        : "The claim was not approved. The reason from the claims team is shown below." };
  }
  if (c.status === "SETTLED") {
    const amount = approved ?? est;
    return { kind: "paid", amount, source, headline: `${inr(amount)} paid`,
      detail: "Settled. The money has been paid out." };
  }
  if (c.status === "APPROVED" || c.status === "FAST_TRACK_APPROVED") {
    const amount = approved ?? est;
    if (amount && amount > 0) {
      return { kind: "approved", amount, source, headline: `${inr(amount)} approved`,
        detail: c.garage.network
          ? `Cashless at ${c.garage.name}: the workshop bills us directly.`
          : `Pay ${c.garage.name} and we reimburse you this amount.` };
    }
  }
  if (c.status === "GARAGE_ESTIMATE_PENDING") {
    return { kind: "with_workshop", amount: null, source: null, headline: "Workshop is pricing your repair",
      detail: `${c.garage.name} is preparing an itemised estimate. Your payout is worked out from their prices.` };
  }
  if (c.status === "REJECT_RECOMMENDED") {
    return { kind: "on_hold", amount: null, source: null, headline: "Payout under review",
      detail: "A senior officer is checking the claim before anything is decided." };
  }
  if (priced && est !== null && est > 0) {
    return { kind: "estimated", amount: est, source,
      headline: `${inr(est)} estimated`,
      detail: source === "workshop"
        ? "Worked out from the workshop's verified estimate. It becomes final when an officer approves it."
        : source === "insured_value"
          ? "Your car's insured value minus the deductible. Final once an officer approves it."
          : "Worked out from the prices on your claim. Final once an officer approves it." };
  }
  return { kind: "awaiting_pricing", amount: null, source: null, headline: "Not priced yet",
    detail: "You don't price the repair. A workshop does, and your payout is worked out from their estimate." };
}

export type Actor = "you" | "claimdesk" | "workshop" | "done";

export interface NextAction {
  actor: Actor;
  title: string;
  body: string;
  /** The single primary thing the customer can do here, if any. */
  cta: "send_docs" | "decide" | "add_photo" | null;
}

export function nextAction(c: CustomerClaim): NextAction {
  const missing = c.missing_documents;
  const pay = payoutState(c);
  switch (c.status) {
    case "CUSTOMER_CONFIRMATION_PENDING":
      return { actor: "you", cta: "decide", title: "Your decision: claim or keep your bonus",
        body: `We'd pay ${inr(c.estimated_payable_inr)}, but claiming resets your no-claim bonus at renewal, and that could cost more than the repair. You choose.` };
    case "SETTLED":
      return { actor: "done", cta: null, title: "All done: your claim is paid", body: pay.detail };
    case "REJECTED":
      return { actor: "done", cta: null, title: "This claim was not approved",
        body: c.officer_reason ? `From the claims team: ${c.officer_reason}` : "The reason is in your timeline below." };
    case "WITHDRAWN":
      return { actor: "done", cta: null, title: "Withdrawn. Your no-claim bonus is safe",
        body: "You can file again any time if you change your mind." };
    case "AUTO_CLOSED":
      return { actor: "done", cta: null, title: "Closed: documents didn't arrive",
        body: "File again once you have everything. It takes about two minutes." };
  }
  if (missing.length) {
    return { actor: "you", cta: "send_docs",
      title: `Send ${missing.length === 1 ? "1 document" : `${missing.length} documents`} to keep things moving`,
      body: `We still need: ${missing.map(docLabel).join(", ")}. Review starts the moment they're in.` };
  }
  if (c.status === "APPROVED" || c.status === "FAST_TRACK_APPROVED") {
    return { actor: "workshop", cta: null, title: "Approved: your repair can start",
      body: `Take your car to ${c.garage.name}, ${c.garage.city}. ${pay.detail}` };
  }
  if (c.status === "GARAGE_ESTIMATE_PENDING") {
    return { actor: "workshop", cta: c.photo_attached ? null : "add_photo",
      title: `${c.garage.name} is pricing your repair`,
      body: "Nothing needed from you. We'll finalise your payout as soon as their estimate arrives." };
  }
  if (pay.kind === "estimated") {
    return { actor: "claimdesk", cta: null, title: "A claims officer is checking the numbers",
      body: `${pay.headline}, waiting for an officer's sign-off. Nothing needed from you.` };
  }
  return { actor: "claimdesk", cta: c.photo_attached ? null : "add_photo",
    title: "We're arranging a workshop estimate",
    body: c.photo_attached
      ? "A claims officer is reviewing your claim and will send the car for a verified repair estimate. Nothing needed from you."
      : "Nothing is required. Adding a clear photo of the damage helps the officer and the workshop move faster." };
}

export type StageState = "done" | "current" | "upcoming" | "skipped";
export interface Stage { key: string; label: string; state: StageState; note?: string }

export function stages(c: CustomerClaim): Stage[] {
  const pay = payoutState(c);
  const closedNoPay = CLOSED_NO_PAY.has(c.status);
  const docsDone = c.missing_documents.length === 0;
  const priced = pay.kind === "estimated" || pay.kind === "approved" || pay.kind === "paid";
  const decided = pay.kind === "approved" || pay.kind === "paid" || c.status === "REJECTED";

  const s: Stage[] = [
    { key: "filed", label: "Filed", state: "done" },
    { key: "docs", label: "Documents", state: docsDone ? "done" : "current" },
    { key: "pricing", label: "Repair priced", state: priced ? "done" : docsDone ? "current" : "upcoming",
      note: pay.kind === "with_workshop" ? "At the workshop" : undefined },
    { key: "decision", label: "Decision", state: decided ? "done" : priced ? "current" : "upcoming",
      note: c.status === "CUSTOMER_CONFIRMATION_PENDING" ? "Yours to make" : undefined },
    { key: "paid", label: "Paid", state: pay.kind === "paid" ? "done" : pay.kind === "approved" ? "current" : "upcoming" },
  ];
  if (closedNoPay) {
    // Close the journey where it stopped; later stages never happen.
    let hitCurrent = false;
    for (const st of s) {
      if (st.state === "current" && !hitCurrent) { hitCurrent = true; st.state = "done"; st.note = "Closed"; continue; }
      if (st.state !== "done") st.state = "skipped";
    }
    if (c.status === "REJECTED") s[3] = { ...s[3], state: "done", note: "Not approved" };
  }
  return s;
}
