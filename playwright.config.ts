import { defineConfig, devices } from "@playwright/test";

// DEMO=1 runs the same tests against the public demo build; DEMO_URL=https://... against a deployed one.
const demo = !!process.env.DEMO || !!process.env.DEMO_URL;
const port = demo ? 5214 : 5213;

export default defineConfig({
  testDir: "e2e",
  // SHOTS=1 runs only the screenshot script (e2e/*.shot.ts) instead of the tests.
  testMatch: process.env.SHOTS ? "**/*.shot.ts" : "**/*.spec.ts",
  // One dev server holds one in-memory billing state; tests reset it, so run them one at a time.
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL: process.env.DEMO_URL ?? `http://localhost:${port}`, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  ...(process.env.DEMO_URL
    ? {}
    : {
        webServer: {
          command: demo
            ? `npx vite build --mode demo && npx vite preview --outDir dist-demo --port ${port} --strictPort`
            : `npx vite --port ${port} --strictPort`,
          port,
          reuseExistingServer: !process.env.CI,
        },
      }),
});
