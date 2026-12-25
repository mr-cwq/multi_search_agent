import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { Report } from "@msa/core/browser";

import { ReportView } from "../src/views/ReportView";
import { reportDocument, reportWithAttacks } from "./report-fixture";
import { clientAnswering } from "./support/fake-client";

/**
 * The citation panel: one quote at a time, opened from a number, closed by a button
 * or by Escape, and focus handed back to the number that asked.
 *
 * A click on a `<button>` is also what a keyboard does: Enter and Space on a native
 * button produce a click, so the click asserted here *is* the Tab→Enter path minus
 * the browser. What cannot be delegated to the browser is the return of focus, so
 * that is asserted directly with `document.activeElement`.
 *
 * The same number appears on more than one claim (`[1]` twice, `[2]` twice), which is
 * the case a "find the badge by label" test would otherwise paper over: `badge(2, 1)`
 * is the second `[2]` on the page, and the panel must open for that click, not for
 * whichever badge happened to be first.
 */

afterEach(() => {
  cleanup();
});

function renderReport(body: unknown): void {
  render(<ReportView id="run_01" client={clientAnswering(body)} />);
}

/** The `index`-th badge for citation `n`, once the document has arrived. */
async function badge(n: number, index = 0): Promise<HTMLElement> {
  const all = await screen.findAllByLabelText(`引用 ${String(n)}`);

  return all[index] as HTMLElement;
}

function withReachable(reachable: readonly (boolean | null)[]): Report {
  const report = reportDocument();

  return {
    ...report,
    citations: report.citations.map((citation, index) => ({
      ...citation,
      reachable: reachable[index] ?? null,
    })),
  };
}

describe("opening a citation", () => {
  it("shows the quote, its page, where in the page it starts, and what the verifier said", async () => {
    renderReport(reportDocument());

    fireEvent.click(await badge(2));

    const panel = screen.getByRole("complementary", { name: "引用 2" });

    expect(panel.textContent).toContain("Ordering by rank runs the bm25 scorer over the matched rows.");
    expect(panel.textContent).toContain("https://example.test/ranking");
    expect(panel.textContent).toContain("第 40 个字符");
    // `null` is the verifier saying it did not look, not saying the page is gone.
    expect(panel.textContent).toContain("未探活");
    expect(panel.textContent).not.toContain("探活失败");
  });

  it("keeps one panel: opening a second number replaces the first rather than stacking", async () => {
    renderReport(reportDocument());

    fireEvent.click(await badge(2));
    fireEvent.click(await badge(1));

    expect(screen.getAllByRole("complementary")).toHaveLength(1);
    const panel = screen.getByRole("complementary", { name: "引用 1" });

    expect(panel.textContent).toContain("FTS5 maintains an inverted index mapping tokens to rows.");
    expect(panel.textContent).not.toContain("bm25 scorer");
    expect((await badge(2)).getAttribute("aria-expanded")).toBe("false");
  });

  it("words a probed page as probed, and a gone page as gone", async () => {
    renderReport(withReachable([true, false]));

    fireEvent.click(await badge(1));
    expect(screen.getByRole("complementary").textContent).toContain("探活通过");

    fireEvent.click(await badge(2));
    expect(screen.getByRole("complementary").textContent).toContain("探活失败");
  });
});

describe("closing a citation", () => {
  it("puts focus on the panel, and Escape hands it back to the number that opened it", async () => {
    renderReport(reportDocument());

    fireEvent.click(await badge(2, 1));

    // Focus moved into the panel, so Escape is heard by the panel and not by the page.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("收起引用");

    fireEvent.keyDown(screen.getByRole("complementary"), { key: "Escape" });

    expect(screen.queryByRole("complementary")).toBeNull();
    // Same number, same badge: a report may cite `[2]` on more than one line.
    expect(document.activeElement).toBe(await badge(2, 1));
  });

  it("closes from its own button, and the button does not leave focus on a gone element", async () => {
    renderReport(reportDocument());

    fireEvent.click(await badge(1));
    fireEvent.click(screen.getByLabelText("收起引用"));

    expect(screen.queryByRole("complementary")).toBeNull();
    expect(document.activeElement).toBe(await badge(1));
  });
});

describe("the citation's own text is data", () => {
  it("prints a `javascript:` url instead of linking it", async () => {
    renderReport(reportWithAttacks());

    fireEvent.click(await badge(1));

    const panel = screen.getByRole("complementary");

    expect(panel.textContent).toContain("javascript:alert(1)");
    // No anchor at all, so there is no href to be followed and no `onclick` to run.
    expect(panel.querySelector("a")).toBeNull();
    expect(panel.querySelector("script, img, svg")).toBeNull();
  });
});
