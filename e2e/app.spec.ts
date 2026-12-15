import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";

test.beforeEach(async ({ page, request }) => {
  await request.post("/api/sim/reset");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Billing" })).toBeVisible();
});

async function subscribe(page: Page, seats: number) {
  const input = page.getByRole("spinbutton", { name: "Seats" });
  await input.fill(String(seats));
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await expect(page.getByText("Simulated checkout · no real payment")).toBeVisible();
  await page.getByRole("button", { name: "Pay with test card" }).click();
  await expect(page.getByRole("status")).toHaveText("Payment received. Your subscription is active.");
}

const sim = (page: Page) => page.getByRole("complementary", { name: "Stripe simulator" });

/** Simulator radios mirror server state, so they turn checked once the server has answered. */
async function pick(page: Page, name: string) {
  const radio = sim(page).getByRole("radio", { name });
  await radio.click();
  await expect(radio).toBeChecked();
}

test("subscribe, fill the seats, buy one more", async ({ page }) => {
  await expect(page.getByText("No subscription yet")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Invite by email" })).toBeDisabled();
  await subscribe(page, 4);
  await expect(page.getByText("4 of 4 used").or(page.getByText("3 of 4 used"))).toBeVisible();

  const invite = page.getByRole("textbox", { name: "Invite by email" });
  await invite.fill("dana@acme.test");
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(page.getByText("4 of 4 used")).toBeVisible();
  await expect(page.getByText("All 4 seats are taken. Add a seat to invite someone.")).toBeVisible();

  await page.getByRole("button", { name: "More seats" }).last().click();
  await expect(page.getByText(/charged today \(prorated\)/)).toBeVisible();
  await page.getByRole("button", { name: "Add 1 seat" }).click();
  await expect(page.getByRole("status")).toHaveText("Seats updated to 5.");
  await expect(page.getByText("4 of 5 used")).toBeVisible();

  const log = page.getByRole("table");
  await expect(log.getByText("checkout.session.completed")).toBeVisible();
  await expect(log.getByText("invoice.created")).toBeVisible();
});

test("a failed renewal shows the grace banner, then read-only; paying restores access", async ({ page }) => {
  await subscribe(page, 3);
  await pick(page, "Declines");
  await sim(page).getByRole("button", { name: "Jump to renewal" }).click();
  await expect(page.getByText("Your last payment failed")).toBeVisible();
  await expect(page.getByText("Seats can be changed once the subscription is in good standing.")).toBeVisible();

  await sim(page).getByRole("button", { name: "+7 days" }).click();
  await expect(page.getByText("Read-only: payment overdue")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Invite by email" })).toBeDisabled();

  await pick(page, "Works");
  await sim(page).getByRole("button", { name: "Retry open invoice now" }).click();
  await expect(page.getByText("Read-only: payment overdue")).toBeHidden();
  await expect(page.locator(".pill-active")).toBeVisible();
});

test("duplicates and forged webhooks show up in the log and change nothing", async ({ page }) => {
  await pick(page, "Each twice");
  await subscribe(page, 3);
  const log = page.getByRole("table");
  await expect(log.getByText("Duplicate")).toHaveCount(4);
  await sim(page).getByRole("button", { name: "Send forged webhook" }).click();
  await expect(log.getByText("Signature verification failed")).toBeVisible();
  await expect(page.getByText("3 of 3 used")).toBeVisible();
});

test("a declined card at checkout keeps you on checkout with an error", async ({ page }) => {
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await page.getByRole("button", { name: "Use a card that declines" }).click();
  await expect(page.getByRole("status")).toHaveText("Your card was declined. Nothing was charged.");
  await expect(page.getByRole("button", { name: "Pay with test card" })).toBeVisible();
});

test("no axe violations, light and dark", async ({ page }) => {
  await subscribe(page, 5);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.map((v) => `${scheme}: ${v.id}`)).toEqual([]);
  }
});
