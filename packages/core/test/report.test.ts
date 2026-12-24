import { describe, expect, it } from "vitest";

import type { Citation, ReportStats } from "../src/domain/claim.js";
import type { Evidence } from "../src/domain/evidence.js";
import {
  checklistOf,
  citationOf,
  claimDraftOf,
  documentsOf,
  draftReportOf,
  markdownOf,
  publishedReportOf,
  reportJsonOf,
  reportOf,
  selectForReport,
} from "../src/domain/report.js";
import type { DraftMetadata, Report } from "../src/domain/report.js";

/**
 * The report's rules that are decided without a model: what a citation looks like,
 * what 24k characters of evidence may contain, and how the report renders once the
 * gate has numbered it.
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

const METADATA: DraftMetadata = {
  rounds: 2,
  sources: ["https://example.test/a"],
  degraded: [],
  usage: { inputTokens: 10, outputTokens: 20, microUsd: 13 },
  costUsd: "0.000013",
  pricingVersion: "2026-12-01",
  model: "gpt-4o-mini",
};

const STATS: ReportStats = {
  claimsTotal: 2,
  unsupportedTotal: 0,
  citationOffered: 2,
  citationResolved: 2,
  citationResolveRatio: 1,
  byReason: { no_citation: 0, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 },
};

function citation(n: number, url: string, offset: number): Citation {
  return {
    n,
    evidenceId: `ev_${String(n)}`,
    documentId: `doc_${String(n)}`,
    url,
    offset,
    quote: `quote ${String(n)}`,
    reachable: null,
  };
}

describe("the draft report", () => {
  it("keeps the claims the model wrote, and the block lines it cited", () => {
    const draft = draftReportOf(
      "How fts5 ranks",
      [
        { title: "What it is", claims: [{ text: "A virtual table module.", cites: [1] }] },
        { title: "How it ranks", claims: [{ text: "bm25, per row.", cites: [2, 3] }] },
      ],
      ["ev_a", "ev_b", "ev_c"],
      METADATA,
    );

    expect(draft.title).toBe("How fts5 ranks");
    expect(draft.sections.map((section) => section.claims.length)).toEqual([1, 1]);
    expect(draft.sections[1]?.claims[0]?.cites).toEqual([2, 3]);
    // The manifest is what a block number is resolved through, so it must be the
    // evidence the prompt actually showed, in that order.
    expect(draft.shown).toEqual(["ev_a", "ev_b", "ev_c"]);
    expect(draft.metadata).toBe(METADATA);
  });

  it("cites a passage by its page and its offset", () => {
    expect(citationOf(passage("a", 1204, "x"))).toBe("[https://example.test/a#1204]");
  });
});

describe("the published report", () => {
  it("names its claims in reading order, across sections", () => {
    const report = reportOf(
      "How fts5 ranks",
      [
        { title: "What it is", claims: [{ text: "One.", citations: [1] }] },
        {
          title: "How it ranks",
          claims: [
            { text: "Two.", citations: [1, 2] },
            { text: "Three.", citations: [2] },
          ],
        },
      ],
      {
        citations: [citation(1, "https://example.test/a", 0), citation(2, "https://example.test/b", 12)],
        unsupported: [],
        stats: STATS,
        metadata: { ...METADATA, gateVersion: 1 },
      },
    );

    expect(report.sections[0]?.claims.map((claim) => claim.id)).toEqual(["c1"]);
    expect(report.sections[1]?.claims.map((claim) => claim.id)).toEqual(["c2", "c3"]);
  });

  it("pins the published shape: title, sections of claims, citations, unsupported, stats, metadata", () => {
    const report = reportOf(
      "How fts5 ranks",
      [{ title: "What it is", claims: [{ text: "A virtual table module.", citations: [1] }] }],
      {
        citations: [citation(1, "https://example.test/a", 0)],
        unsupported: [{ text: "bm25 needs a corpus.", reason: "no_citation", cites: [], section: "What it is" }],
        stats: STATS,
        metadata: { ...METADATA, gateVersion: 1 },
      },
    );

    // A reference a later reader can hold on to: `report.json` is a published
    // shape, so a field that moves is a break, not a detail (ADR-0021).
    expect(Object.keys(report)).toEqual(["title", "sections", "citations", "unsupported", "stats", "metadata"]);
    expect(Object.keys(report.sections[0] ?? {})).toEqual(["title", "claims"]);
    expect(Object.keys(report.sections[0]?.claims[0] ?? {})).toEqual(["id", "text", "citations"]);
    expect(Object.keys(report.citations[0] ?? {})).toEqual([
      "n",
      "evidenceId",
      "documentId",
      "url",
      "offset",
      "quote",
      "reachable",
    ]);
    expect(Object.keys(report.unsupported[0] ?? {})).toEqual(["text", "reason", "cites", "section"]);
    expect(Object.keys(report.stats)).toEqual([
    "claimsTotal",
    "unsupportedTotal",
    "citationOffered",
    "citationResolved",
    "citationResolveRatio",
    "byReason",
  ]);
    expect(Object.keys(report.stats.byReason)).toEqual([
      "no_citation",
      "missing_evidence",
      "offset_mismatch",
      "source_gone",
    ]);
    expect(report.metadata.gateVersion).toBe(1);
  });

  it("renders every claim with the numbers it cites, and one reference per number", () => {
    const report = reportOf(
      "How fts5 ranks",
      [
        { title: "What it is", claims: [{ text: "A virtual table module.", citations: [1] }] },
        { title: "How it ranks", claims: [{ text: "bm25, per row.", citations: [1, 2] }] },
      ],
      {
        citations: [
          citation(1, "https://example.test/a", 0),
          citation(2, "https://example.test/b", 12),
        ],
        unsupported: [],
        stats: STATS,
        metadata: { ...METADATA, gateVersion: 1 },
      },
    );

    expect(markdownOf(report)).toBe(
      [
        "# How fts5 ranks",
        "",
        "## What it is",
        "",
        "A virtual table module. [1]",
        "",
        "## How it ranks",
        "",
        "bm25, per row. [1][2]",
        "",
        "## References",
        "",
        "1. https://example.test/a#0",
        "2. https://example.test/b#12",
      ].join("\n"),
    );
  });
});

describe("reading a stored draft", () => {
  const draft = {
    title: "How fts5 ranks",
    sections: [{ title: "What it is", claims: [{ text: "A virtual table module.", cites: [1] }] }],
    shown: ["ev_a"],
    metadata: METADATA,
  };

  it("reads back the draft it wrote", () => {
    expect(claimDraftOf(draft)).toEqual(draft);
  });

  it("refuses a manifest or a citation that is not the shape it claims", () => {
    // A stored payload is only as trustworthy as the last thing that wrote it: an
    // id that is a number, or a line that is a string, is not a draft.
    expect(claimDraftOf({ ...draft, shown: [1] })).toBeNull();
    expect(claimDraftOf({ ...draft, sections: [{ title: "s", claims: [{ text: "a", cites: ["1"] }] }] })).toBeNull();
    expect(claimDraftOf({ ...draft, metadata: null })).toBeNull();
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
});

describe("the checklist", () => {
  it("quotes each document's first 200 characters, cited by the line it will occupy", () => {
    const evidence = [passage("a", 0, "z".repeat(300)), passage("b", 0, "short")];

    const checklist = checklistOf(evidence);

    expect(checklist.sections.map((section) => section.title)).toEqual([
      "https://example.test/a",
      "https://example.test/b",
    ]);
    expect(checklist.sections[0]?.claims[0]?.text).toBe("z".repeat(200));
    expect(checklist.sections[0]?.claims[0]?.cites).toEqual([1]);
    expect(checklist.sections[1]?.claims[0]?.cites).toEqual([2]);
    // The manifest has to list exactly the passages the checklist cites, or the
    // gate cannot resolve a single one of them.
    expect(checklist.shown).toEqual(["ev_a_0", "ev_b_0"]);
  });
});

/**
 * The document a program reads. `report.json` is the artifact itself, not a
 * second shape beside it: what a reader parses is the report the gate published,
 * with its fields in the order the shape declares and one trailing newline, so
 * "the same run" means the same bytes at every entry point.
 */
describe("the report as a document", () => {
  const oneClaim: Report = reportOf(
    "t",
    [{ title: "s", claims: [{ text: "a claim.", citations: [] }] }],
    {
      citations: [],
      unsupported: [],
      stats: {
        claimsTotal: 1,
        unsupportedTotal: 0,
        citationOffered: 1,
        citationResolved: 0,
        citationResolveRatio: 0,
        byReason: { no_citation: 0, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 },
      },
      metadata: {
        rounds: 1,
        sources: [],
        degraded: [],
        usage: { inputTokens: 0, outputTokens: 0, microUsd: 0 },
        costUsd: "0.000000",
        pricingVersion: "2026-12-01",
        model: "m",
        gateVersion: 1,
      },
    },
  );

  it("writes the report itself, two-space indented, ending in one newline", () => {
    expect(reportJsonOf(oneClaim)).toBe(
      [
        "{",
        '  "title": "t",',
        '  "sections": [',
        "    {",
        '      "title": "s",',
        '      "claims": [',
        "        {",
        '          "id": "c1",',
        '          "text": "a claim.",',
        '          "citations": []',
        "        }",
        "      ]",
        "    }",
        "  ],",
        '  "citations": [],',
        '  "unsupported": [],',
        '  "stats": {',
        '    "claimsTotal": 1,',
        '    "unsupportedTotal": 0,',
        '    "citationOffered": 1,',
        '    "citationResolved": 0,',
        '    "citationResolveRatio": 0,',
        '    "byReason": {',
        '      "no_citation": 0,',
        '      "missing_evidence": 0,',
        '      "offset_mismatch": 0,',
        '      "source_gone": 0',
        "    }",
        "  },",
        '  "metadata": {',
        '    "rounds": 1,',
        '    "sources": [],',
        '    "degraded": [],',
        '    "usage": {',
        '      "inputTokens": 0,',
        '      "outputTokens": 0,',
        '      "microUsd": 0',
        "    },",
        '    "costUsd": "0.000000",',
        '    "pricingVersion": "2026-12-01",',
        '    "model": "m",',
        '    "gateVersion": 1',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("reads back as the same report, citations and metadata included", () => {
    const report = reportOf(
      "How fts5 ranks",
      [{ title: "How it ranks", claims: [{ text: "bm25, per row. [1]", citations: [1] }] }],
      {
        citations: [citation(1, "https://example.test/a", 12)],
        unsupported: [],
        stats: STATS,
        metadata: { ...METADATA, gateVersion: 1 },
      },
    );

    const parsed: unknown = JSON.parse(reportJsonOf(report));

    expect(publishedReportOf(parsed)).toEqual(report);
  });
});
