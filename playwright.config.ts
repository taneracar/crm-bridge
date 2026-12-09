import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // One dev server holds one in-memory bridge; tests reset it, so run them one at a time.
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: { baseURL: "http://localhost:5208", trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: { command: "npx vite --port 5208 --strictPort", port: 5208, reuseExistingServer: !process.env.CI },
});
