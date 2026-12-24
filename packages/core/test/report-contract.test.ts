import { describe, expect, it } from "vitest";

import { parseReportAnswer } from "../src/contracts/report.js";

/**
 * The report answer as a contract: which shapes the gate can work with, and which
 * ones make it impossible. Whether a sentence is *true* is not asked here — that
 * is the support gate's question, and a contract that answered it would be a
 * second, weaker judge of the same thing (ADR-0021).
 */

const ANSWER = {
  title: "How fts5 ranks",
  sections: [
    {
      title: "What it is",
      claims: [
        { text: "FTS5 is a virtual table module.", cites: [1] },
        { text: "It ships with SQLite.", cites: [2, 3] },
      ],
    },
  ],
};

describe("the report answer contract", () => {
  it("accepts the shape a report is written in", () => {
    const parsed = parseReportAnswer(ANSWER);

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.sections[0]?.claims.map((claim) => claim.cites)).toEqual([[1], [2, 3]]);
    }
  });

  it("accepts a claim that cites nothing, because that is the gate's verdict to give", () => {
    // "No citation" is `no_citation` — a verdict, and a report is allowed to be
    // wrong in a way the report can show. Refusing it here would turn an
    // unsupported claim into a schema failure and cost a repair call.
    const parsed = parseReportAnswer({
      title: "How fts5 ranks",
      sections: [{ title: "What it is", claims: [{ text: "It is a module.", cites: [] }] }],
    });

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.sections[0]?.claims[0]?.cites).toEqual([]);
    }
  });

  it("accepts a claim whose cites are left out, and reads it as citing nothing", () => {
    const parsed = parseReportAnswer({
      title: "How fts5 ranks",
      sections: [{ title: "What it is", claims: [{ text: "It is a module." }] }],
    });

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.sections[0]?.claims[0]?.cites).toEqual([]);
    }
  });

  it("refuses a claim that says nothing", () => {
    const parsed = parseReportAnswer({
      title: "How fts5 ranks",
      sections: [{ title: "What it is", claims: [{ text: "   ", cites: [1] }] }],
    });

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe("E_LLM_SCHEMA");
      expect(parsed.error.details?.["reason"]).toBe("report_schema");
    }
  });

  it("refuses a section with no claims", () => {
    const parsed = parseReportAnswer({ title: "How fts5 ranks", sections: [{ title: "What it is", claims: [] }] });

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.details?.["reason"]).toBe("report_schema");
    }
  });

  it("refuses a citation of line zero: block numbers start at one", () => {
    const parsed = parseReportAnswer({
      title: "How fts5 ranks",
      sections: [{ title: "What it is", claims: [{ text: "It is a module.", cites: [0] }] }],
    });

    expect(parsed.ok).toBe(false);
  });
});
