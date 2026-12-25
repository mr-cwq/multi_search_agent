import { RUN_STATUSES, categoryOf } from "@msa/core/browser";
import { describe, expect, it } from "vitest";

/**
 * The one thing this ticket owes the web side: a page can name a core constant
 * through the door, and the page's own toolchain resolves it.
 *
 * It is deliberately tiny and deliberately here rather than in `web:contract`. The
 * contract suite runs in node and reads both entries; this runs in happy-dom, under
 * `apps/web/tsconfig.json`'s `paths` for types and through `exports` to
 * `dist/browser.js` for the value. If either half of that dual track were wrong,
 * this would fail and the node-side suite would not.
 */
describe("the browser door", () => {
  it("hands a page the same vocabulary the server uses", () => {
    expect(RUN_STATUSES).toContain("succeeded");
    expect(categoryOf("E_BUDGET_EXCEEDED")).toBe("budget");
  });
});
