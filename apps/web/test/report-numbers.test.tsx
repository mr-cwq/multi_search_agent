import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ReportView } from "../src/views/ReportView";
import { reportDocument, reportWithFourRefusals, reportWithNoOffers } from "./report-fixture";
import { clientAnswering } from "./support/fake-client";

/**
 * The three numbers and the four-reason distribution.
 *
 * The interesting cases are the two that a percentage gets wrong: nothing offered
 * (ratio `1`, which must not print as `100%`) and a reason with zero counts (which
 * must not draw a bar of width zero, because that is a rendered fact about nothing).
 */

afterEach(() => {
  cleanup();
});

function renderReport(body: unknown): void {
  render(<ReportView id="run_01" client={clientAnswering(body)} />);
}

function reasonRows(): HTMLElement[] {
  return within(screen.getByRole("list", { name: "未被支撑的原因分布" })).getAllByRole("listitem");
}

describe("the report's numbers", () => {
  it("shows the ratio as x / y beside the percentage, because a percentage alone hides the sample", async () => {
    renderReport(reportDocument());

    await screen.findByText("FTS5 的倒排索引把词映射到行，而不是把行映射到词。");

    expect(screen.getByText("3")).toBeTruthy();
    expect(screen.getByText("4 / 4")).toBeTruthy();
    expect(screen.getByText("100%")).toBeTruthy();
  });

  it("keeps a partial ratio partial: three of four is `3 / 4` and `75%`, not `4 / 4`", async () => {
    const report = reportDocument();

    renderReport({
      ...report,
      stats: { ...report.stats, citationResolved: 3, citationOffered: 4, citationResolveRatio: 0.75 },
    });

    await screen.findByText("FTS5 的倒排索引把词映射到行，而不是把行映射到词。");

    expect(screen.getByText("3 / 4")).toBeTruthy();
    expect(screen.getByText("75%")).toBeTruthy();
    expect(screen.queryByText("100%")).toBeNull();
  });

  it("says nothing was offered instead of congratulating an empty set with 100%", async () => {
    renderReport(reportWithNoOffers());

    await screen.findByText("这一条没有引任何东西。");

    expect(screen.getByText("0 / 0")).toBeTruthy();
    expect(screen.getByText("没有断言给出来处")).toBeTruthy();
    // The ratio is `1` in the document (the gate's convention), which is exactly the
    // number that must not reach a screen as "100%".
    expect(screen.queryByText("100%")).toBeNull();
    expect(screen.queryByText(/NaN|Infinity|%/u)).toBeNull();
  });

  it("gives every reason its count, with a bar for the ones that happened", async () => {
    renderReport(reportWithFourRefusals());

    await screen.findByText("4 条断言未被支撑");

    const rows = reasonRows();

    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.getAttribute("data-family"))).toEqual(["model", "model", "library", "library"]);
    // One each of four, so every bar is a quarter and every row carries one.
    for (const row of rows) {
      expect(row.querySelector('[aria-hidden="true"]')).toBeTruthy();
      expect(row.querySelector("[style]")?.getAttribute("style")).toBe("width: 25%;");
    }
  });

  it("draws no bar for a reason with zero, because a zero-width bar is a fact about nothing", async () => {
    renderReport(reportDocument());

    await screen.findByText("FTS5 的倒排索引把词映射到行，而不是把行映射到词。");

    for (const row of reasonRows()) {
      expect(row.textContent).toContain("0");
      expect(row.querySelector('[aria-hidden="true"]')).toBeNull();
    }
  });
});
