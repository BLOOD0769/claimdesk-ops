// The customer's reading of a claim: next action, payout state and journey
// stages. These rules carry the brief's "an estimate awaiting garage pricing
// is never shown as an approved payout".
import { describe, expect, it } from "vitest";
import type { CustomerClaim } from "@shared/api/types";
import { nextAction, payoutState, stages } from "@shared/claim/journey";
import { customerWording } from "@shared/claim/status";

const ALL_DOCS = ["RC", "DRIVING_LICENCE", "REPAIR_ESTIMATE", "PHOTOS"];

function claim(over: Partial<CustomerClaim> = {}): CustomerClaim {
  return {
    claim_id: "CL-0117", claim_type: "accident", status: "MANUAL_REVIEW", incident_date: "2026-12-11",
    reported_at: "2026-12-12 10:00", description: "Clipped a pillar.", documents_submitted: ALL_DOCS,
    missing_documents: [], estimated_payable_inr: null, approved_amount_inr: null, payout_breakdown: null,
    officer_reason: null, photo_attached: true, timeline: [],
    policy: { policy_no: "MP-1006", holder_first_name: "Neha", make_model: "Maruti Baleno", reg_no: "KA-03-LM-4321", zero_dep_addon: false },
    garage: { garage_id: "G-01", name: "Silk Board Motors", city: "Bengaluru", network: true },
    ...over,
  } as unknown as CustomerClaim;
}
const workshopBreakdown = { type: "repair", source: "garage_estimate", gross_estimate_inr: 11600, payable_inr: 6350, lines: [] };
const customerBreakdown = { type: "repair", gross_estimate_inr: 8000, payable_inr: 5200, lines: [] };

describe("payoutState", () => {
  it("unpriced claim is 'not priced yet', never an amount", () => {
    const p = payoutState(claim());
    expect(p.kind).toBe("awaiting_pricing");
    expect(p.amount).toBeNull();
  });

  it("at the workshop: pricing in progress, no amount", () => {
    expect(payoutState(claim({ status: "GARAGE_ESTIMATE_PENDING" })).kind).toBe("with_workshop");
  });

  it("workshop-priced but not approved is an estimate, sourced to the workshop", () => {
    const p = payoutState(claim({ estimated_payable_inr: 6350, payout_breakdown: workshopBreakdown } as never));
    expect(p).toMatchObject({ kind: "estimated", amount: 6350, source: "workshop" });
    expect(p.headline).toContain("estimated");
  });

  it("customer-priced estimate is labelled as such", () => {
    const p = payoutState(claim({ estimated_payable_inr: 5200, payout_breakdown: customerBreakdown } as never));
    expect(p).toMatchObject({ kind: "estimated", source: "your_estimate" });
  });

  it("approved uses the approved amount over the estimate", () => {
    const p = payoutState(claim({ status: "APPROVED", estimated_payable_inr: 6000, approved_amount_inr: 6350, payout_breakdown: workshopBreakdown } as never));
    expect(p).toMatchObject({ kind: "approved", amount: 6350 });
    expect(p.detail).toContain("Cashless");
  });

  it("approved with ₹0 payable does not claim an approved payout", () => {
    const p = payoutState(claim({ status: "APPROVED", estimated_payable_inr: 0, approved_amount_inr: 0 } as never));
    expect(p.kind).not.toBe("approved");
  });

  it("reject-recommended shows 'under review' (the customer is not told before a human decides)", () => {
    const p = payoutState(claim({ status: "REJECT_RECOMMENDED", estimated_payable_inr: 6350, payout_breakdown: workshopBreakdown } as never));
    expect(p.kind).toBe("on_hold");
    expect(JSON.stringify(nextAction(claim({ status: "REJECT_RECOMMENDED" })))).not.toMatch(/reject/i);
  });

  it("settled is paid; rejected and withdrawn have no payout", () => {
    expect(payoutState(claim({ status: "SETTLED", approved_amount_inr: 6350 } as never)).kind).toBe("paid");
    expect(payoutState(claim({ status: "REJECTED" })).kind).toBe("none");
    expect(payoutState(claim({ status: "WITHDRAWN" })).kind).toBe("none");
  });
});

describe("nextAction", () => {
  it("missing documents put the customer on the hook", () => {
    const a = nextAction(claim({ status: "DOCS_PENDING", missing_documents: ["RC", "PHOTOS"] }));
    expect(a).toMatchObject({ actor: "you", cta: "send_docs" });
    expect(a.title).toContain("2 documents");
  });

  it("NCB decision is the customer's", () => {
    expect(nextAction(claim({ status: "CUSTOMER_CONFIRMATION_PENDING", estimated_payable_inr: 3000 } as never)))
      .toMatchObject({ actor: "you", cta: "decide" });
  });

  it("at the workshop, the workshop acts; a missing photo is offered", () => {
    expect(nextAction(claim({ status: "GARAGE_ESTIMATE_PENDING", photo_attached: false } as never)))
      .toMatchObject({ actor: "workshop", cta: "add_photo" });
  });

  it("approved: the repair can start", () => {
    const a = nextAction(claim({ status: "APPROVED", approved_amount_inr: 6350, payout_breakdown: workshopBreakdown } as never));
    expect(a.title).toBe("Approved: your repair can start");
  });

  it("closed claims are done", () => {
    for (const status of ["SETTLED", "REJECTED", "WITHDRAWN", "AUTO_CLOSED"]) expect(nextAction(claim({ status })).actor).toBe("done");
  });
});

describe("stages", () => {
  const states = (c: CustomerClaim) => Object.fromEntries(stages(c).map((s) => [s.key, s.state]));

  it("filed with all docs: pricing is the current stage", () => {
    expect(states(claim())).toEqual({ filed: "done", docs: "done", pricing: "current", decision: "upcoming", paid: "upcoming" });
  });
  it("approved: only payment remains", () => {
    expect(states(claim({ status: "APPROVED", approved_amount_inr: 6350, payout_breakdown: workshopBreakdown } as never)))
      .toEqual({ filed: "done", docs: "done", pricing: "done", decision: "done", paid: "current" });
  });
  it("auto-closed for documents: later stages are skipped", () => {
    const s = states(claim({ status: "AUTO_CLOSED", missing_documents: ["RC"] }));
    expect(s.docs).toBe("done");
    expect([s.pricing, s.decision, s.paid]).toEqual(["skipped", "skipped", "skipped"]);
  });
});

describe("customerWording", () => {
  it("translates status codes in timeline text and leaves the rest", () => {
    expect(customerWording("Moved from MANUAL_REVIEW to APPROVED — looks good")).toBe("Moved from In review to Approved — looks good");
    expect(customerWording("RC received for KA-03-LM-4321")).toBe("RC received for KA-03-LM-4321");
  });
  it("never reveals a reject recommendation", () => {
    expect(customerWording("Moved to REJECT_RECOMMENDED")).toBe("Moved to In review");
  });
});
