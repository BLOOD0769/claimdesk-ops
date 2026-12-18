import { expect, test } from "@playwright/test";
import { CUSTOMER, MOBILE, OPS, resetDb, shot } from "./helpers";

// The suite's API runs with GEMINI_API_KEY="" — both AI workflows must
// degrade to the manual path with nothing lost.

test.beforeEach(async ({ request }) => { await resetDb(request); });

test.describe("without a Gemini key", () => {
  test.describe("customer filing assistant", () => {
    test.use({ viewport: MOBILE, isMobile: true, hasTouch: true });

    test("says it's unavailable and hands what was typed to the form", async ({ page }) => {
      const said = "Someone reversed into my parked Baleno last night, rear bumper cracked. Policy MP-1006.";
      await page.goto(`${CUSTOMER}/?view=chat`);
      await page.getByLabel("Message").fill(said);
      await page.getByRole("button", { name: "Send" }).click();
      await expect(page.getByText("The assistant isn't available right now")).toBeVisible();
      await expect(page.getByLabel("Message")).toBeDisabled();
      await shot(page, "ai-customer-assistant-offline");

      await page.getByRole("button", { name: /Continue in the form/ }).click();
      await expect(page.getByLabel("Policy number")).toHaveValue("MP-1006");
      await page.getByLabel("Vehicle registration").fill("KA-03-LM-4321");
      await page.getByRole("button", { name: "Find my policy" }).click();
      await page.getByRole("button", { name: /Continue/ }).click();
      await expect(page.getByLabel("What happened, in your own words")).toHaveValue(said);
    });
  });

  test.describe("ops reviewer copilot", () => {
    test("the case brief works (no model needed); a recommendation says copilot is offline", async ({ page }) => {
      await page.goto(`${OPS}/?claim=CL-0115`);
      const panel = page.locator("#copilot");
      await panel.getByRole("button", { name: "Case brief" }).click();
      await expect(panel.locator("dl.brief")).toContainText("Engine payable");
      await panel.getByRole("button", { name: "Ask for a recommendation" }).click();
      await expect(panel.getByText("Copilot offline on this deployment")).toBeVisible();
      await panel.scrollIntoViewIfNeeded();
      await shot(page, "ai-ops-copilot-offline");

      // The manual decision path is untouched.
      await expect(page.locator(".moves input[type=radio]").first()).toBeEnabled();
    });
  });
});
