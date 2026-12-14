import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // SHOTS=1 runs only the screenshot script (e2e/*.shot.ts) instead of the tests.
  testMatch: process.env.SHOTS ? "**/*.shot.ts" : "**/*.spec.ts",
  // One dev server holds one in-memory billing state; tests reset it, so run them one at a time.
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL: "http://localhost:5213", trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: { command: "npx vite --port 5213 --strictPort", port: 5213, reuseExistingServer: !process.env.CI },
});
