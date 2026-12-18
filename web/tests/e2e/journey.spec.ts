import { expect, test } from "@playwright/test";
import { CUSTOMER, DESKTOP, GARAGE, MOBILE, OPS, damagePng, expectNoSidewaysScroll, resetDb, shot } from "./helpers";

test("claim journey: file on a phone → ops routes → workshop prices → ops approves → customer sees the approved payout", async ({ browser, request }) => {
  await resetDb(request);

  // ---------------------------------------------------------------- customer files (mobile)
  const cctx = await browser.newContext({ viewport: MOBILE, isMobile: true, hasTouch: true });
  const c = await cctx.newPage();
  await c.goto(CUSTOMER);
  await expect(c.getByRole("heading", { name: /Let's get it fixed/ })).toBeVisible();
  await shot(c, "customer-1-start");

  await c.getByLabel("Policy number").fill("MP-1006");
  await c.getByLabel("Vehicle registration").fill("KA-03-LM-4321");
  await c.getByRole("button", { name: "Find my policy" }).click();
  await expect(c.getByText("Neha's Maruti Baleno")).toBeVisible();
  await c.getByRole("button", { name: /Continue/ }).click();

  await c.locator("label.type-card", { hasText: "Accident" }).click();
  await c.getByLabel("Date of the incident").fill("2026-12-11");
  await c.getByLabel("What happened, in your own words").fill(
    "Reversing out of a mall basement, I clipped a concrete pillar. Rear bumper cracked and the left tail lamp is loose.");
  await expectNoSidewaysScroll(c);
  await shot(c, "customer-2-what-happened");
  await c.getByRole("button", { name: /Continue/ }).click();

  await c.locator("label.garage-opt", { hasText: "Silk Board Motors" }).click();
  await c.getByRole("button", { name: /Continue/ }).click();

  for (const doc of await c.locator("label.doc-check").all()) await doc.click();
  await c.locator('.photo[data-kind="damage"] input[type=file]').setInputFiles({ name: "rear-bumper.png", mimeType: "image/png", buffer: damagePng() });
  await expect(c.locator('.photo[data-kind="damage"] img')).toBeVisible();
  await c.getByRole("button", { name: /Continue/ }).click();

  await expect(c.getByText("Check & file", { exact: false }).first()).toBeVisible();
  await expectNoSidewaysScroll(c);
  await shot(c, "customer-3-review", true);
  await c.getByRole("button", { name: "File my claim" }).click();

  await expect(c.getByRole("heading", { name: "You're covered from here." })).toBeVisible();
  const claimId = (await c.locator(".ticket-xl").innerText()).trim();
  expect(claimId).toMatch(/^CL-\d{4}$/);
  await expect(c.locator(".upload-list li").first()).toHaveAttribute("data-done", "true");
  await expect(c.locator(".receipt-next strong")).toHaveText("We're arranging a workshop estimate");
  await expectNoSidewaysScroll(c);
  await shot(c, "customer-4-receipt", true);

  await c.getByRole("button", { name: /Track this claim/ }).click();
  await expect(c.locator(".next-card h2")).toHaveText("We're arranging a workshop estimate");
  await expect(c.locator(".payout")).toHaveAttribute("data-kind", "awaiting_pricing");
  await expect(c.getByText("Not priced yet")).toBeVisible();
  await expectNoSidewaysScroll(c);
  await shot(c, "customer-5-tracker-unpriced", true);

  // ---------------------------------------------------------------- ops routes it (desktop)
  const octx = await browser.newContext({ viewport: DESKTOP });
  const o = await octx.newPage();
  await o.goto(OPS);
  await o.getByLabel("Search claims").fill(claimId);
  await o.locator(`#q-${claimId}`).click();
  const why = o.locator("#why");
  await expect(why.getByRole("heading")).toHaveText("No repair prices yet — send it to a workshop");
  await expect(why.locator(".rule-card")).toContainText("R8");
  await shot(o, "ops-1-unpriced-claim");

  await o.getByLabel("Internal note").fill("INTERNAL-ONLY: called the customer, RC verified against the photo.");
  await o.getByRole("button", { name: "Add note" }).click();
  await expect(o.locator(".notes")).toContainText("INTERNAL-ONLY");

  await o.getByLabel("Workshop", { exact: true }).selectOption("G-01");
  await o.getByLabel("Note for the workshop").fill("Rear bumper and left tail lamp. Check the bumper brackets.");
  await o.getByRole("button", { name: "Send for estimate" }).click();
  await expect(o.locator(".case-title .pill")).toHaveText("At workshop");

  // ---------------------------------------------------------------- workshop prices it (phone)
  const gctx = await browser.newContext({ viewport: MOBILE, isMobile: true, hasTouch: true });
  const g = await gctx.newPage();
  await g.goto(GARAGE);
  await g.getByLabel("Workshop", { exact: true }).selectOption("G-01");
  const card = g.locator(".job-card", { hasText: claimId });
  await expect(card).toBeVisible();
  await expect(card.locator("img.job-thumb")).toBeVisible();
  await shot(g, "garage-1-jobs", true);
  await card.click();

  await expect(g.getByRole("heading", { name: "Maruti Baleno" })).toBeVisible();
  for (const [part, price] of [["Rear bumper", "7200"], ["Paint", "2600"], ["Labour", "1800"]] as const) {
    await g.locator(".quick-chip", { hasText: part }).click();
    await expect(g.locator(".line").last().locator("input[inputmode=numeric]")).toBeFocused();
    await g.keyboard.type(price);
  }
  await g.locator(".line").nth(1).getByText("paint", { exact: true }).click();
  await expect(g.locator(".totalbar strong")).toHaveText("₹11,600");
  await expectNoSidewaysScroll(g);
  await shot(g, "garage-2-estimate-editor");
  await g.getByRole("button", { name: "Review & send" }).click();
  await expect(g.getByRole("dialog")).toBeVisible();
  await shot(g, "garage-3-preview");
  await g.getByRole("button", { name: "Send ₹11,600 to ClaimDesk" }).click();
  await expect(g.getByRole("heading", { name: "Estimate received" })).toBeVisible();
  await expect(g.getByText("Delivered to ClaimDesk ops")).toBeVisible();
  await shot(g, "garage-4-sent");

  // ---------------------------------------------------------------- ops approves
  await o.reload();
  await expect(why.getByRole("heading")).toHaveText("Workshop estimate received — ready for a decision");
  await expect(o.locator(".est-col.verified .total")).toContainText("₹11,600");
  await expect(o.locator(".source")).toContainText("Workshop's verified estimate");
  await o.getByRole("radio", { name: "Approved", exact: true }).check();
  const impact = o.locator(".impact");
  await expect(impact).toContainText("Approving pays");
  const amount = (await impact.locator("strong").innerText()).trim();
  expect(amount).toMatch(/^₹[\d,]+$/);
  await o.getByLabel("Reason (the customer sees this)").fill("Workshop estimate verified against the photos. Approved for cashless repair.");
  await shot(o, "ops-2-decide-with-estimates");
  await o.getByRole("button", { name: "Move to Approved" }).click();
  await expect(o.locator(".case-title .pill")).toHaveText("Approved");
  await expect(why.getByRole("heading")).toHaveText("Approved — settle the payout");
  await shot(o, "ops-3-approved");

  // ---------------------------------------------------------------- customer sees the approved payout
  await c.getByRole("button", { name: "Refresh" }).click();
  await expect(c.locator(".payout")).toHaveAttribute("data-kind", "approved");
  await expect(c.locator(".payout-amount")).toHaveText(amount);
  await expect(c.locator(".payout .tag")).toContainText("Approved");
  await expect(c.locator(".next-card h2")).toHaveText("Approved: your repair can start");
  await expect(c.locator(".officer")).toContainText("Workshop estimate verified against the photos");
  // Timeline speaks the customer's language: no raw status codes.
  await expect(c.locator(".events")).not.toContainText("MANUAL_REVIEW");
  // Internal notes never reach the customer.
  await expect(c.locator("body")).not.toContainText("INTERNAL-ONLY");
  await expectNoSidewaysScroll(c);
  await shot(c, "customer-6-tracker-approved", true);

  await cctx.close(); await octx.close(); await gctx.close();
});
