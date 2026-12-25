import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ReportView } from "../src/views/ReportView";
import { reportDocument } from "./report-fixture";
import { clientAnswering } from "./support/fake-client";

/**
 * The report page, read the way the ticket describes it: sections in the document's
 * order, one line per claim, and the numbers each claim rests on beside it.
 *
 * The fixtures go through the real client and the real `ReportDocumentSchema`, so a
 * page that could not read what the route sends fails here. The "no Markdown" case
 * is data rather than a promise: the claim below contains `**` and `#`, and the page
 * has to print them as characters — a page that rendered Markdown would turn them
 * into a `<strong>` and a heading, which is exactly what is asserted to be absent.
 *
 * The fetch resolves a microtask later, so each test awaits its first assertion and
 * only then reads synchronously.
 */

afterEach(() => {
  cleanup();
});

function renderReport(body: unknown, status = 200): void {
  render(<ReportView id="run_01" client={clientAnswering(body, status)} />);
}

describe("the report page", () => {
  it("draws each section in the document's order, and each claim beside its numbers", async () => {
    renderReport(reportDocument());

    await screen.findByText("FTS5 的倒排索引把词映射到行，而不是把行映射到词。");

    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
      "索引",
      "代价",
    ]);
    expect(screen.getByText("bm25 的排序在 FTS5 里是一次 ORDER BY rank。")).toBeTruthy();

    // `[1]` is cited by two claims and `[2]` by two as well: the badge is the claim's
    // own number, and the same number may appear on more than one line.
    expect(screen.getAllByLabelText("引用 1")).toHaveLength(2);
    expect(screen.getAllByLabelText("引用 2")).toHaveLength(2);
    expect(screen.getAllByText("[1]")).toHaveLength(2);
  });

  it("prints a claim's characters as characters: Markdown in a claim is not a heading", async () => {
    const report = reportDocument();
    const starred = {
      ...report,
      sections: [
        {
          title: "索引",
          claims: [{ id: "c1", text: "这一条带 **星号** 与 # 井号", citations: [1] }],
        },
      ],
    };

    renderReport(starred);

    await screen.findByText("这一条带 **星号** 与 # 井号");

    // Neither a bold run nor a heading was produced by the asterisks and the hash.
    expect(document.querySelector("strong")).toBeNull();
    expect(screen.queryByText("星号")).toBeNull();
    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["索引"]);
  });

  it("gives a claim that cites nothing no badge, because an empty one would teach a reader otherwise", async () => {
    const report = reportDocument();
    const uncited = {
      ...report,
      sections: [
        {
          title: "索引",
          claims: [{ id: "c1", text: "这一条没有引任何东西。", citations: [] as number[] }],
        },
      ],
    };

    renderReport(uncited);

    await screen.findByText("这一条没有引任何东西。");

    expect(screen.queryAllByLabelText(/^引用 /u)).toHaveLength(0);
  });

  it("says a run has no report yet rather than showing it as this page being broken", async () => {
    renderReport({ error: { code: "E_REPORT_NOT_FOUND", message: "this run has no report" } }, 404);

    await screen.findByText("这条 run 还没有报告。");

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refuses a report that is missing a block, and names the block", async () => {
    // A document with `sections` taken out — what an older row, or a writer that grew
    // a seventh block, would look like to this schema.
    const withoutSections: Record<string, unknown> = { ...reportDocument() };
    delete withoutSections["sections"];

    renderReport(withoutSections);

    await screen.findByRole("alert");

    expect(screen.getByText(/sections/u)).toBeTruthy();
  });
});
