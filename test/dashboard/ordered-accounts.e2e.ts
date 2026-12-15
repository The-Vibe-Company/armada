import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("save, reorder and launch a Codex template with an independent monthly API limit", { session: "large" }, async ({
  app,
  screen,
  browser,
}) => {
  const name = "Codex spending journey";
  await app.open("/templates");
  await screen.getByRole("button", "New template").tap();
  await screen.getByRole("textbox", "Template name").fill(name);
  await screen.getByRole("button", /^Snapshot:/).tap();
  await screen.getByPlaceholder("Search snapshot").fill("snapshot-002");
  await screen.getByRole("option", /^snapshot-002 · Boat cloud/).tap();
  await screen.getByRole("button", "Codex", { exact: true }).tap();
  await screen.getByRole("button", "Use accounts in order").tap();
  const first = screen.getByRole("combobox", "Step 1", { exact: true });
  await first.selectOption("model-account-010 · Organization · Subscription");
  await screen.getByLabel("Skip at % used").fill("50");
  await screen.getByRole("button", "Add step").tap();
  await screen.getByRole("combobox", "Step 2", { exact: true }).selectOption("model-account-003 · Organization · API");
  await screen.getByLabel("Model override").nth(1).fill("gpt-6.3-astra");
  await screen.getByRole("button", "Add step").tap();
  await screen
    .getByRole("combobox", "Step 3", { exact: true })
    .selectOption(
      "model-account-4-international-platform-observability-and-release-engineering-with-a-very-long-unbroken-suffix · Organization · Subscription",
    );
  await expect(screen.getByLabel("Skip at % used")).toHaveCount(2);
  await screen.getByRole("button", "Move step 3 up").tap();
  expect(
    await browser.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]');
      return dialog instanceof HTMLElement && dialog.scrollWidth <= dialog.clientWidth;
    }),
  ).toBe(true);
  await screen.getByRole("button", "Save template").tap();
  await expect(screen.getByRole("dialog", "New template")).toBeHidden();
  await screen.getByRole("link", name, { exact: true }).tap();
  const panel = browser.locator(`[data-template-panel="${name}"]`);
  const steps = panel.getByRole("list", "Account order").getByRole("listitem");
  await expect(steps.nth(0)).toContainText("Skip at 50% used");
  await expect(steps.nth(1)).toContainText("Skip at 90% used");
  await expect(steps.nth(2)).toContainText("gpt-6.3-astra · API");
  const limit = panel.getByRole("region", "API spending limit");
  await limit.getByRole("button", "Set limit").tap();
  await limit.getByLabel("Limit in USD").fill("1000");
  await limit.getByLabel("Reference date and time (UTC)").fill("2026-01-31T12:15");
  await expect(limit).toContainText("Shorter months");
  expect(
    await browser.evaluate(() => {
      const form = document.querySelector('[aria-label="API spending limit"] form');
      return form instanceof HTMLFormElement && form.scrollWidth <= form.clientWidth;
    }),
  ).toBe(true);
  await limit.getByRole("button", "Save limit").tap();
  await expect(limit).toContainText("$0 of $1000");
  await screen.getByRole("button", "Change", { exact: true }).tap();
  await expect(screen.getByLabel("Skip at % used").first()).toHaveValue("50");
  await screen.getByRole("button", "Move step 2 up").tap();
  await screen.getByRole("button", "Save as version 2").tap();
  await expect(screen.getByRole("dialog", `Change ${name}`)).toBeHidden();
  await expect(steps.nth(0)).toContainText("Skip at 90% used");
  await expect(limit).toContainText("$0 of $1000");
  await app.open("/templates");
  await screen.getByRole("button", `Launch from ${name}`).tap();
  await screen.getByLabel("Task").fill("Review the budget fixture");
  await expect(screen.getByRole("button", /^Account ·/)).toHaveCount(0);
  await screen.getByRole("button", "Launch", { exact: true }).tap();
  await expect(browser).toHaveURL(/\/sandboxes\/[0-9a-f-]+$/);
  await app.open("/templates");
  await screen.getByRole("link", name, { exact: true }).tap();
  await screen.getByRole("button", "Remove", { exact: true }).tap();
  await screen.getByRole("button", "Remove template").tap();
  await expect(browser.locator(`[data-template="${name}"]`)).toHaveCount(0);
});

test("edit, verify and remove an API key limit", { session: "alice" }, async ({ app, screen }) => {
  await app.open("/harness");
  const details = screen.getByRole("button", "Anthropic API key Details");
  await details.tap();
  const limit = screen.getByRole("region", "API spending limit");
  await limit.getByRole("button", "Set limit").tap();
  await limit.getByLabel("Limit in USD").fill("0");
  await limit.getByLabel("Reset", { exact: true }).selectOption("Daily");
  await limit.getByLabel("Reference date and time (UTC)").fill("2026-12-01T04:30");
  await limit.getByRole("button", "Save limit").tap();
  await expect(limit).toContainText("Limit reached");
  await expect(limit).toContainText("04:30 UTC");
  await limit.getByRole("button", "Edit limit").tap();
  await limit.getByLabel("Limit in USD").fill("50.25");
  await limit.getByLabel("Reset", { exact: true }).selectOption("Weekly");
  await limit.getByRole("button", "Save limit").tap();
  await expect(limit).toContainText("$0 of $50.25");
  await app.open("/harness");
  await details.tap();
  await expect(limit).toContainText("Weekly");
  await limit.getByRole("button", "Edit limit").tap();
  await limit.getByRole("button", "Remove limit").tap();
  await limit.getByRole("button", "Confirm removal").tap();
  await expect(limit).toContainText("No limit on this account");
});

test("an organization member can inspect the key limit without editing it", { session: "large" }, async ({
  app,
  screen,
}) => {
  await app.open("/harness");
  await screen.getByRole("button", "model-account-003 Details", { exact: true }).tap();
  const limit = screen.getByRole("region", "API spending limit");
  await expect(limit).toContainText("No limit on this account");
  await expect(limit.getByRole("button")).toHaveCount(0);
});
