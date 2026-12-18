import { expect, test, type Page, type Route } from "@playwright/test";
import { CUSTOMER, GARAGE, MOBILE, OPS, damagePng, expectNoSidewaysScroll, fileViaApi, resetDb, shot } from "./helpers";
import { API } from "./helpers";

// Loading, empty, validation-error and retry states, portal by portal.
// Failures are injected at the network layer (the API itself is untouched),
// then lifted so the retry path runs against the real backend.

/**
 * Drop matching requests as a lost connection until fix() is called. (Not
 * "fail N times": React StrictMode in dev mounts effects twice, so a count
 * would depend on how many identical reads a screen happens to make.)
 */
async function breakRoute(page: Page, url: string | RegExp, method?: string) {
  let broken = true;
  await page.route(url, (route: Route) => {
    if (!broken || (method && route.request().method() !== method)) return route.fallback();
    return route.abort("failed");
  });
  return () => { broken = false; };
}

/** Hold matching requests until the returned release() is called. */
async function hold(page: Page, url: string | RegExp) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route(url, async (route) => { await gate; await route.fallback(); });
  return release;
}

test.beforeEach(async ({ request }) => { await resetDb(request); });

test.describe("customer portal", () => {
  test.use({ viewport: MOBILE, isMobile: true, hasTouch: true });

  test("wizard: validation errors focus the first problem; unknown policy explains what to do", async ({ page }) => {
    await page.goto(CUSTOMER);
    await page.getByRole("button", { name: /Continue/ }).click();
    await expect(page.getByText("Enter your policy number. It looks like MP-1006.")).toBeVisible();
    await expect(page.getByLabel("Policy number")).toBeFocused();
    await expect(page.getByLabel("Policy number")).toHaveAttribute("aria-invalid", "true");
    await shot(page, "states-customer-validation");

    await page.getByLabel("Policy number").fill("MP-9999");
    await page.getByLabel("Vehicle registration").fill("KA-01-ZZ-0000");
    await page.getByRole("button", { name: "Find my policy" }).click();
    await expect(page.getByText("We couldn't match that policy and registration")).toBeVisible();

    await page.getByLabel("Policy number").fill("MP-1006");
    await page.getByLabel("Vehicle registration").fill("KA-03-LM-4321");
    await page.getByRole("button", { name: "Find my policy" }).click();
    await page.getByRole("button", { name: /Continue/ }).click();
    await page.getByLabel("Date of the incident").fill("2027-01-05");
    await page.getByRole("button", { name: /Continue/ }).click();
    await expect(page.getByText("Pick the option that best matches.")).toBeVisible();
    await expect(page.getByText(/The date can't be after today/)).toBeVisible();
    await expect(page.getByText("A sentence about what happened helps")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("wizard: draft survives a reload, failed filing keeps every entry and retries", async ({ page }) => {
    const fixFiling = await breakRoute(page, `${API}/api/claims`, "POST");
    await page.goto(CUSTOMER);
    await page.getByLabel("Policy number").fill("MP-1006");
    await page.getByLabel("Vehicle registration").fill("KA-03-LM-4321");
    await page.getByRole("button", { name: "Find my policy" }).click();
    await page.getByRole("button", { name: /Continue/ }).click();
    await page.locator("label.type-card", { hasText: "Accident" }).click();
    await page.getByLabel("Date of the incident").fill("2026-12-10");
    await page.getByLabel("What happened, in your own words").fill("A scooter scraped the front left door at a signal.");

    // A reload mid-way (phone locked, tab discarded) keeps the draft.
    await page.reload();
    await expect(page.getByLabel("What happened, in your own words")).toHaveValue("A scooter scraped the front left door at a signal.");
    await page.getByRole("button", { name: /Continue/ }).click();

    await expect(page.locator("label.garage-opt").first()).toBeVisible();
    await page.locator("label.garage-opt", { hasText: "Silk Board Motors" }).click();
    await page.getByRole("button", { name: /Continue/ }).click();
    for (const doc of await page.locator("label.doc-check").all()) await doc.click();
    await page.getByRole("button", { name: /Continue/ }).click();

    await page.getByRole("button", { name: "File my claim" }).click();
    await expect(page.getByText("Not sent yet. Your entries are safe")).toBeVisible();
    await expect(page.getByText("A scooter scraped the front left door at a signal.")).toBeVisible();
    await shot(page, "states-customer-retry");
    fixFiling();
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("heading", { name: "You're covered from here." })).toBeVisible();
  });

  test("wizard: workshop list error state retries", async ({ page }) => {
    await page.goto(CUSTOMER);
    await page.getByLabel("Policy number").fill("MP-1006");
    await page.getByLabel("Vehicle registration").fill("KA-03-LM-4321");
    await page.getByRole("button", { name: "Find my policy" }).click();
    await page.getByRole("button", { name: /Continue/ }).click();
    await page.locator("label.type-card", { hasText: "Accident" }).click();
    await page.getByLabel("Date of the incident").fill("2026-12-10");
    await page.getByLabel("What happened, in your own words").fill("Hail dented the bonnet in the parking lot.");
    // Force a fresh fetch that fails, by reloading with the route broken.
    await page.route(`${API}/api/garages`, (r) => r.abort("failed"));
    await page.reload();
    await page.getByRole("button", { name: /Continue/ }).click();
    await expect(page.getByRole("heading", { name: "Couldn't load workshops" })).toBeVisible();
    await page.unroute(`${API}/api/garages`);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator("label.garage-opt", { hasText: "Silk Board Motors" })).toBeVisible();
  });

  test("tracker: loading, not-found, and error with retry", async ({ page }) => {
    await page.goto(`${CUSTOMER}/?view=track`);
    await page.getByRole("button", { name: "Show my claim" }).click();
    await expect(page.getByText("Enter the claim ID from your receipt, like CL-0117.")).toBeVisible();
    await expect(page.getByLabel("Claim ID")).toBeFocused();

    await page.getByLabel("Claim ID").fill("CL-0999");
    await page.getByLabel("Policy number").fill("MP-1006");
    await page.getByRole("button", { name: "Show my claim" }).click();
    await expect(page.getByRole("heading", { name: "No claim matches those details" })).toBeVisible();

    const release = await hold(page, /\/api\/customer\/claims\/CL-0101\?/);
    await page.getByLabel("Claim ID").fill("CL-0101");
    await page.getByLabel("Policy number").fill("MP-1008");
    await page.getByRole("button", { name: "Show my claim" }).click();
    await expect(page.getByLabel("Loading your claim")).toBeVisible();
    await shot(page, "states-customer-loading");
    release();
    await expect(page.locator(".next-card")).toBeVisible();

    await page.unrouteAll();
    const fixTrack = await breakRoute(page, /\/api\/customer\/claims\/CL-0101\?/);
    await page.reload();
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    fixTrack();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator(".next-card")).toBeVisible();
  });
});

test.describe("ops portal", () => {
  test("queue: loading skeleton, error with retry, empty search, failed decision keeps the reason", async ({ page }) => {
    const release = await hold(page, /\/api\/claims\?/);
    await page.goto(OPS);
    await expect(page.getByLabel("Loading queue")).toBeVisible();
    await shot(page, "states-ops-loading");
    await page.unrouteAll();
    release();
    await expect(page.locator('[role="option"]').first()).toBeVisible();

    const fixQueue = await breakRoute(page, /\/api\/claims\?/);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Queue didn't load" })).toBeVisible();
    await shot(page, "states-ops-error");
    fixQueue();
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator('[role="option"]').first()).toBeVisible();

    await page.getByLabel("Search claims").fill("nobody-has-this-name");
    await expect(page.getByRole("heading", { name: "No claims match" })).toBeVisible();
    await shot(page, "states-ops-empty");
    await page.getByRole("button", { name: "Clear search & filters" }).click();
    await expect(page.locator('[role="option"]').first()).toBeVisible();

    // Keyboard: j moves down the queue, Enter-free (selection follows focus).
    await page.locator("body").click({ position: { x: 5, y: 300 } });
    await page.keyboard.press("j");
    await expect(page).toHaveURL(/claim=CL-\d{4}/);

    // A decision that fails keeps the officer's reason and offers a retry.
    await page.getByLabel("Search claims").fill("CL-0115");
    await page.locator("#q-CL-0115").click();
    const radios = page.locator(".moves input[type=radio]");
    await radios.first().check();
    await page.getByLabel("Reason (the customer sees this)").fill("Checked the RC against the policy.");
    const fixDecision = await breakRoute(page, `${API}/api/claims/CL-0115`, "PATCH");
    await page.getByRole("button", { name: /^Move to / }).click();
    await expect(page.getByText("Not sent yet. Your entries are safe")).toBeVisible();
    await expect(page.getByLabel("Reason (the customer sees this)")).toHaveValue("Checked the RC against the policy.");
    await shot(page, "states-ops-retry");
    fixDecision();
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByText("Not sent yet. Your entries are safe")).toHaveCount(0);
  });
});

test.describe("garage portal", () => {
  test.use({ viewport: MOBILE, isMobile: true, hasTouch: true });

  test("jobs: loading, empty, error with retry; editor validates, keeps unsent edits across reload, retries", async ({ page, request }) => {
    // Empty: the first workshop has nothing to price after a reset.
    const release = await hold(page, /\/api\/garage\/jobs/);
    await page.goto(GARAGE);
    await expect(page.getByLabel("Loading jobs")).toBeVisible();
    release();
    await page.getByLabel("Workshop", { exact: true }).selectOption("G-10");
    await expect(page.getByRole("heading", { name: "No cars waiting for an estimate" })).toBeVisible();
    await shot(page, "states-garage-empty");

    // Put a job in G-01's queue through the real API.
    const filed = await fileViaApi(request, { garage_id: "G-01" });
    const photo = await request.post(`${API}/api/claims/${filed.claim_id}/photo?kind=damage&filename=door.png`, {
      headers: { "Content-Type": "image/png" }, data: damagePng(),
    });
    expect(photo.ok()).toBeTruthy();
    const routed = await request.post(`${API}/api/claims/${filed.claim_id}/garage-request`, { data: { garage_id: "G-01", note: "Left door scrape" } });
    expect(routed.ok()).toBeTruthy();

    await page.unrouteAll();
    const fixJobs = await breakRoute(page, `${API}/api/garage/jobs`, "GET");
    await page.getByLabel("Workshop", { exact: true }).selectOption("G-01");
    await expect(page.getByRole("heading", { name: "Jobs didn't load" })).toBeVisible();
    fixJobs();
    await page.getByRole("button", { name: "Try again" }).click();
    await page.locator("button.job-card", { hasText: filed.claim_id }).click();

    // Validation: an empty line is caught before the preview.
    await page.locator(".quick-chip", { hasText: "Door panel" }).click();
    await page.getByRole("button", { name: "Review & send" }).click();
    await expect(page.getByText("Enter a price above ₹0")).toBeVisible();
    await shot(page, "states-garage-validation");
    await page.keyboard.type("5400");
    await page.locator(".quick-chip", { hasText: "Labour" }).click();
    await page.keyboard.type("1500");
    await expectNoSidewaysScroll(page);

    // Unsent edits survive a reload.
    await page.reload();
    await expect(page.locator(".totalbar strong")).toHaveText("₹6,900");

    const fixSend = await breakRoute(page, new RegExp(`/api/garage/jobs/${filed.claim_id}/estimate`), "POST");
    await page.getByRole("button", { name: "Review & send" }).click();
    await page.getByRole("button", { name: "Send ₹6,900 to ClaimDesk" }).click();
    await expect(page.getByText("Not sent yet. Your entries are safe")).toBeVisible();
    await shot(page, "states-garage-retry");
    fixSend();
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("heading", { name: "Estimate received" })).toBeVisible();
  });
});
