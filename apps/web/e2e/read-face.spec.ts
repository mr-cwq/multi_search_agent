import { expect, fx, test } from "./support/env";

/**
 * Reading, in a browser: one load, no network, no model.
 *
 * The two cases here answer the question "is the product reachable at its own
 * address, with its own artifacts?" — a list that links to a run, a run that links to
 * its report, a report whose claims can be opened, and the same report reachable
 * without a mouse. Everything below is asserted against the fixture that
 * `make-db.mjs` built, so a page that rendered constants would fail: the question,
 * the claims and the citation count all come from the database.
 */

test("列表 → 详情 → 报告：一条 run 的断言与它的引用", async ({ page }) => {
  // The list: built from `GET /runs`, so the fixture's two runs are both here.
  await page.goto("/ui/runs");
  await expect(page.getByRole("heading", { name: "跑过什么" })).toBeVisible();

  // By href, not by the question: the fixture has three runs on one question (one
  // published and two untouched), so "the first row" would be whichever the list put
  // there — the fixture would decide what this case was testing.
  const row = page.locator(`a[href="/ui/runs/${fx.reportRun}"]`).first();
  await expect(row).toBeVisible();
  await row.click();

  // The detail: one run, its question, and the way to its product.
  await expect(page.getByRole("heading", { name: "一条 run" })).toBeVisible();
  await expect(page.getByRole("heading", { name: fx.question })).toBeVisible();

  const toReport = page.getByRole("link", { name: "这条 run 的报告" });
  await expect(toReport).toBeVisible();
  await toReport.click();

  // The report: claims from the published report, each carrying its citation number.
  await expect(page.getByText(fx.firstClaim)).toBeVisible();
  await expect(page.getByRole("button", { name: "引用 1" }).first()).toBeVisible();

  const badge = page.getByRole("button", { name: "引用 1" }).first();
  await badge.click();

  // The panel is the evidence itself: the page's own words, and where they came from.
  const panel = page.locator("#citation-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator("blockquote")).not.toBeEmpty();
  await expect(panel).toContainText("corpus.eval");
  await expect(panel).toContainText("第");

  // Clicking the same number again closes it — one number, one answer at a time.
  await badge.click();
  await expect(panel).toBeHidden();
});

test("键盘可达：Tab 到引用、Enter 展开、Escape 收起并回到原处", async ({ page }) => {
  await page.goto(`/ui/runs/${encodeURIComponent(fx.reportRun)}/report`);
  await expect(page.getByText(fx.firstClaim)).toBeVisible();

  // No `click()`, no `focus()`: the case is that a keyboard alone gets there. Tab
  // walks the page's own order — links, then the claim badges — until the first
  // citation badge holds focus.
  const badge = page.getByRole("button", { name: "引用 1" }).first();
  let reached = false;
  for (let presses = 0; presses < 60 && !reached; presses += 1) {
    await page.keyboard.press("Tab");
    reached = await badge.evaluate((element) => element === document.activeElement);
  }
  expect(reached, "Tab never reached the first citation badge").toBe(true);

  await page.keyboard.press("Enter");
  const panel = page.locator("#citation-panel");
  await expect(panel).toBeVisible();
  await expect(badge).toHaveAttribute("aria-expanded", "true");

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  // Back where the reader was, not at the top of the document: Escape is a step back,
  // not a reset.
  await expect(badge).toBeFocused();
});
