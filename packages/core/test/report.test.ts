import { describe, expect, it } from "vitest";

import type { Evidence } from "../src/domain/evidence.js";
import {
  bodyOf,
  checklistSection,
  citationOf,
  documentsOf,
  draftReportOf,
  evidenceLine,
  selectForReport,
} from "../src/domain/report.js";
import type { ReportMetadata } from "../src/domain/report.js";

/**
 * The report's two rules that are decided without a model: what a citation looks
 * like, and what 24k characters of evidence may contain.
 */

function passage(documentId: string, offset: number, quote: string, url = `https://example.test/${documentId}`): Evidence {
  return {
    id: `ev_${documentId}_${String(offset)}`,
    documentId,
    url,
    quote,
    offset,
    contentHash: `hash_${documentId}`,
    publishedAt: null,
    fetchedAt: 1,
  };
}

const METADATA: ReportMetadata = {
  rounds: 2,
  sources: ["https://example.test/a"],
  degraded: [],
  usage: { inputTokens: 10, outputTokens: 20, microUsd: 13 },
  costUsd: "0.000013",
  pricingVersion: "2026-12-01",
  model: "gpt-4o-mini",
};

describe("the draft report", () => {
  it("builds the body out of the sections, so the two cannot disagree", () => {
    const report = draftReportOf(
      "How fts5 ranks",
      [
        { title: "What it is", body: "A virtual table. [https://a#0]" },
        { title: "How it ranks", body: "bm25, per row. [https://b#12]" },
      ],
      METADATA,
    );

    expect(report.body).toBe(bodyOf(report.sections));
    expect(report.body).toContain("## What it is");
    for (const section of report.sections) {
      expect(report.body).toContain(section.body);
    }
  });

  it("cites a passage by its page and its offset", () => {
    expect(citationOf(passage("a", 1204, "x"))).toBe("[https://example.test/a#1204]");
    expect(evidenceLine(passage("a", 7, "the quote"))).toBe("[https://example.test/a#7] the quote");
  });
});

describe("what a report may read", () => {
  it("keeps at most three passages per document, in offset order", () => {
    const evidence = [
      passage("a", 30, "third"),
      passage("a", 10, "first"),
      passage("a", 20, "second"),
      passage("a", 40, "fourth"),
    ];

    const selection = selectForReport(evidence);

    expect(selection.kept.map((entry) => entry.quote)).toEqual(["first", "second", "third"]);
    // The per-document cap is how the prompt is written, not a shortage: the run
    // gave nothing up by not quoting a fourth passage of the same page.
    expect(selection.truncated).toBe(false);
    expect(selection.dropped).toBe(1);
  });

  it("takes the documents with the most to say first, so the budget buys breadth", () => {
    const evidence = [
      passage("thin", 0, "one"),
      passage("fat", 0, "a"),
      passage("fat", 1, "b"),
      passage("fat", 2, "c"),
    ];

    const selection = selectForReport(evidence);

    expect(selection.documents).toEqual(["fat", "thin"]);
    expect(selection.sources).toEqual(["https://example.test/fat", "https://example.test/thin"]);
  });

  it("cuts by whole passages and says how many it left out", () => {
    // Ten passages of 100 characters: 24k fits all ten, 1k fits nine.
    const evidence = Array.from({ length: 10 }, (_unused, index) =>
      passage(`doc${String(index)}`, 0, "q".repeat(100)),
    );

    const roomy = selectForReport(evidence);
    expect(roomy.truncated).toBe(false);
    expect(roomy.kept).toHaveLength(10);

    const tight = selectForReport(evidence, 1_000);
    expect(tight.truncated).toBe(true);
    expect(tight.kept.length).toBeLessThan(10);
    expect(tight.dropped).toBe(10 - tight.kept.length);
    // Every kept passage is whole: a cut quote would point at text the page does not hold.
    for (const kept of tight.kept) {
      expect(kept.quote).toHaveLength(100);
    }
    expect(tight.chars).toBeLessThanOrEqual(1_000);
  });

  it("groups a document's passages in offset order whatever order they arrived in", () => {
    const grouped = documentsOf([passage("a", 5, "b"), passage("a", 1, "a"), passage("b", 0, "c")]);

    expect(grouped.map((document) => document.documentId)).toEqual(["a", "b"]);
    expect(grouped[0]?.passages.map((entry) => entry.quote)).toEqual(["a", "b"]);
  });

  it("quotes a document's first 200 characters in a checklist, with its citation", () => {
    const document = documentsOf([passage("a", 0, "z".repeat(300))])[0];
    expect(document).toBeDefined();

    const section = checklistSection(document!);

    expect(section.title).toBe("https://example.test/a");
    expect(section.body).toContain("z".repeat(200));
    expect(section.body).not.toContain("z".repeat(201));
    expect(section.body).toContain("[https://example.test/a#0]");
  });
});
