import { test } from "@playwright/test";
// Not a test: `npx playwright test --grep @screens e2e/screens.shot.ts` regenerates docs screenshots.
test("@screens", async ({ page, request }, info) => {
  await request.post("/api/sim/reset");
  await page.goto("/");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await page.getByRole("button", { name: "Pay with test card" }).click();
  await page.getByText("Payment received").waitFor();
  const sim = page.getByRole("complementary", { name: "Stripe simulator" });
  await sim.getByRole("radio", { name: "Declines" }).click();
  await sim.getByRole("button", { name: "Jump to renewal" }).click();
  await page.getByText("Your last payment failed").waitFor();
  await page.screenshot({ path: `${process.env.SHOT_DIR ?? "docs"}/grace-${info.project.name}.png`, fullPage: true });
});
