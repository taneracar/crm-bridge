import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page, request }) => {
  await request.post("/api/sim/reset", { data: {} });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "crm-bridge" })).toBeVisible();
});

test("dry run, real run, conflict resolved, then a quiet run", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.getByRole("button", { name: "Preview sync (dry run)" }).click();
  await expect(page.getByRole("heading", { name: /Dry-run plan/ })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Dry run planned: 4 created, 2 linked");
  // Nothing written yet.
  await expect(page.getByRole("listitem", { name: /conflict$/ })).toHaveCount(0);

  await page.getByRole("button", { name: "Run sync" }).click();
  await expect(page.getByRole("status")).toContainText("Sync finished: 4 created, 2 linked");
  const conflict = page.getByRole("listitem", { name: "A-1005 Last name conflict" });
  await expect(conflict).toBeVisible();
  await expect(page.getByRole("button", { name: "Dismiss A-1007 duplicate applicant" })).toBeVisible();

  await conflict.getByRole("button", { name: "Keep CRM" }).click();
  await expect(page.getByRole("status")).toHaveText("A-1005: kept the CRM last name.");
  await expect(conflict).toHaveCount(0);

  // Echo pass, then nothing at all.
  await page.getByRole("button", { name: "Run sync" }).click();
  await page.getByRole("button", { name: "Run sync" }).click();
  await expect(page.getByText("Nothing changed since the last run.")).toBeVisible();
  expect(errors).toEqual([]);
});

test("a CRM phone edit flows into the PMS on the next sync", async ({ page }) => {
  await page.getByRole("button", { name: "Run sync" }).click();
  await expect(page.getByRole("status")).toContainText("Sync finished");

  const sim = page.getByRole("region", { name: "Simulate an edit" });
  await sim.getByLabel("System").selectOption("crm");
  await sim.getByLabel("Record").selectOption({ label: "#9004 · Maya Chen" });
  await sim.getByLabel("Field").selectOption("phone");
  await sim.getByLabel("New value").fill("949-555-0199");
  await sim.getByRole("button", { name: "Apply edit" }).click();
  await expect(page.getByRole("status")).toContainText("Edited CRM 9004");

  await page.getByRole("button", { name: "Run sync" }).click();
  await expect(page.getByRole("status")).toContainText("1 PMS updates");
  const pms = page.getByRole("table", { name: /property-management/ });
  await expect(pms.getByRole("row", { name: /A-1001/ })).toContainText("949-555-0199");
});

test("rate limiting is retried and the run still completes", async ({ page }) => {
  await page.getByLabel("CRM/PMS rate limit").selectOption("2");
  await page.getByRole("button", { name: "Run sync" }).click();
  await expect(page.getByRole("status")).toContainText(/0 failed, [1-9]\d* retries/, { timeout: 15_000 });
});

test("no axe violations, no horizontal page scroll", async ({ page }) => {
  await page.getByRole("button", { name: "Run sync" }).click();
  await expect(page.getByRole("status")).toContainText("Sync finished");
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.screenshot({ path: `test-results/screens/${test.info().project.name}.png`, fullPage: true });
});

test("dark mode has no contrast violations", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.getByRole("button", { name: "Run sync" }).click();
  await expect(page.getByRole("status")).toContainText("Sync finished");
  const results = await new AxeBuilder({ page }).withTags(["wcag2aa"]).analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  await page.screenshot({ path: `test-results/screens/${test.info().project.name}-dark.png`, fullPage: true });
});
