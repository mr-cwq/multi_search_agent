import { markdownOf } from "@msa/core/browser";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReportView } from "../src/views/ReportView";
import { reportDocument } from "./report-fixture";
import { clientAnswering } from "./support/fake-client";

/**
 * The way out of the report page: the Markdown a reader copies, and the JSON a
 * machine reads.
 *
 * The copy assertion compares the clipboard's argument with `markdownOf` itself rather
 * than with a string written into this file: the page's promise is that what a reader
 * pastes is what `msa run report` prints, and a copy of the Markdown would only prove
 * the copy.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

function renderReport(): void {
  render(<ReportView id="run_01" client={clientAnswering(reportDocument())} />);
}

describe("copying the report", () => {
  it("puts the CLI's own Markdown on the clipboard, and says it did", async () => {
    const written: string[] = [];
    stubClipboard((text) => {
      written.push(text);
      return Promise.resolve();
    });
    renderReport();

    fireEvent.click(await screen.findByRole("button", { name: "复制 Markdown" }));

    expect(written).toEqual([markdownOf(reportDocument())]);
    expect(await screen.findByText("已复制")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("falls back to a textarea holding the same bytes when the clipboard refuses", async () => {
    stubClipboard(() => Promise.reject(new Error("clipboard is not allowed here")));
    renderReport();

    fireEvent.click(await screen.findByRole("button", { name: "复制 Markdown" }));

    const textarea = await screen.findByRole("textbox", { name: "报告的 Markdown" });

    expect((textarea as HTMLTextAreaElement).value).toBe(markdownOf(reportDocument()));
    expect((textarea as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.getByText(/复制没成功/u)).toBeTruthy();
    expect(screen.queryByText("已复制")).toBeNull();
  });
});

describe("downloading the report", () => {
  it("links to the route with a filename a reader can tell apart", async () => {
    renderReport();

    const link = await screen.findByRole("link", { name: "下载 JSON" });

    expect(link.getAttribute("href")).toBe("/runs/run_01/report");
    expect(link.getAttribute("download")).toBe("run-run_01-report.json");
  });
});
