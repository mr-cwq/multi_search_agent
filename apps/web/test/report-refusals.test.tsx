import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ReportView } from "../src/views/ReportView";
import { reportDocument, reportWithFourRefusals } from "./report-fixture";
import { clientAnswering } from "./support/fake-client";

/**
 * The refusals banner: a count always, the diagnosis on demand, and the four reason
 * codes split into the two families a reader can act on.
 *
 * The count is asserted against the fixture's own length rather than the literal 4,
 * so a fixture that grew a fifth refusal would fail here instead of quietly passing
 * with a stale sentence.
 */

afterEach(() => {
  cleanup();
});

function renderReport(body: unknown): void {
  render(<ReportView id="run_01" client={clientAnswering(body)} />);
}

/** The refusals list, once it is open; the claims list is a different list. */
function refusalRows(): HTMLElement[] {
  return within(screen.getByRole("list", { name: "未被支撑的断言" })).getAllByRole("listitem");
}

describe("the refusals banner", () => {
  it("is absent when nothing was cut, because a banner reading zero is noise", async () => {
    renderReport(reportDocument());

    await screen.findByText("FTS5 的倒排索引把词映射到行，而不是把行映射到词。");

    expect(screen.queryByText(/条断言未被支撑/u)).toBeNull();
    expect(screen.queryByRole("button", { name: /展开/u })).toBeNull();
  });

  it("counts the cut claims, and keeps the list closed until it is asked for", async () => {
    renderReport(reportWithFourRefusals());

    const count = String(reportWithFourRefusals().unsupported.length);
    const toggle = await screen.findByRole("button", { name: `展开这 ${count} 条` });

    expect(screen.getByText(`${count} 条断言未被支撑`)).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // The sentences are not on the page yet: the count is the fact, the list is the
    // diagnosis, and a reader who wants the report should not have to scroll past it.
    expect(screen.queryByText("这一条没有给出来处。")).toBeNull();
  });

  it("gives each refusal its text, its reason code, its section and what it cited", async () => {
    renderReport(reportWithFourRefusals());

    const count = String(reportWithFourRefusals().unsupported.length);
    fireEvent.click(await screen.findByRole("button", { name: `展开这 ${count} 条` }));

    expect(refusalRows()).toHaveLength(Number(count));
    expect(screen.getByText("这一条没有给出来处。")).toBeTruthy();
    expect(screen.getByText("这一条指的是第 7 行，那行不存在。")).toBeTruthy();

    const rows = refusalRows();
    // Reason code, section and cites are all present in each row's own words.
    expect(rows[0]?.textContent).toContain("no_citation");
    expect(rows[0]?.textContent).toContain("小节：索引");
    expect(rows[0]?.textContent).toContain("cites：无");
    expect(rows[1]?.textContent).toContain("missing_evidence");
    expect(rows[1]?.textContent).toContain("[7]");
    expect(rows[2]?.textContent).toContain("offset_mismatch");
    expect(rows[3]?.textContent).toContain("source_gone");
    expect(rows[3]?.textContent).toContain("小节：代价");
  });

  it("paints the model's refusals differently from the library's, because they need different repairs", async () => {
    renderReport(reportWithFourRefusals());

    const count = String(reportWithFourRefusals().unsupported.length);
    fireEvent.click(await screen.findByRole("button", { name: `展开这 ${count} 条` }));

    const families = refusalRows().map((row) => row.getAttribute("data-family"));

    expect(families).toEqual(["model", "model", "library", "library"]);
  });

  it("closes again, so the count remains the only thing a reader who does not care sees", async () => {
    renderReport(reportWithFourRefusals());

    const count = String(reportWithFourRefusals().unsupported.length);
    fireEvent.click(await screen.findByRole("button", { name: `展开这 ${count} 条` }));
    fireEvent.click(screen.getByRole("button", { name: "收起" }));

    expect(screen.queryByText("这一条没有给出来处。")).toBeNull();
    expect(screen.getByText(`${count} 条断言未被支撑`)).toBeTruthy();
  });
});
