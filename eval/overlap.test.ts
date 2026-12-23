import { describe, expect, it } from "vitest";

import type { Evidence, Retrieval } from "@msa/core";

import { overlapOf, overlapReport, OVERLAP_FLOOR } from "./support/overlap.js";

/**
 * The overlap measure, on evidence identities this test builds by hand: the
 * expected ratios come from the definition (shared over union), not from the
 * function's own arithmetic, so a change of measure has to argue with the test.
 */

function evidence(url: string, offset: number, quote: string): Evidence {
  return {
    id: `${url}#${String(offset)}`,
    documentId: `doc:${url}`,
    url,
    quote,
    offset,
    contentHash: `hash:${quote}`,
    publishedAt: null,
    fetchedAt: 0,
  };
}

function run(evidenceItems: readonly Evidence[]): Retrieval {
  return {
    question: "q",
    queries: ["q"],
    documents: [],
    evidence: evidenceItems,
    skips: [],
    fetches: { attempted: 0, succeeded: 0 },
  };
}

const one = evidence("http://a.test/1", 0, "alpha");
const two = evidence("http://a.test/1", 40, "beta");
const three = evidence("http://b.test/2", 10, "gamma");

describe("run-to-run overlap", () => {
  it("is 1 when both runs found exactly the same passages", () => {
    const measured = overlapOf(run([one, two]), run([two, one]));

    expect(measured.ratio).toBe(1);
    expect(measured.shared).toBe(2);
    expect(measured.either).toBe(2);
  });

  it("counts a passage at a different offset as a different passage", () => {
    const moved: Evidence = { ...one, offset: 4 };
    const measured = overlapOf(run([one]), run([moved]));

    expect(measured.ratio).toBe(0);
    expect(measured.shared).toBe(0);
  });

  it("counts the same words on a different URL as a different passage", () => {
    const mirrored: Evidence = { ...one, url: "http://mirror.test/1" };
    const measured = overlapOf(run([one]), run([mirrored]));

    expect(measured.ratio).toBe(0);
  });

  it("divides by the union, so one shared of three distinct is a third", () => {
    const measured = overlapOf(run([one, two]), run([two, three]));

    expect(measured.shared).toBe(1);
    expect(measured.either).toBe(3);
    expect(measured.ratio).toBeCloseTo(1 / 3, 10);
  });

  it("is 0 when either run found nothing, rather than dividing by zero", () => {
    expect(overlapOf(run([]), run([one])).ratio).toBe(0);
    expect(overlapOf(run([]), run([])).ratio).toBe(0);
  });

  it("says in replay that the ratio is undecidable, rather than reporting a number", () => {
    const line = overlapReport(overlapOf(run([one]), run([one])), "replay");

    expect(line).toContain("skipped (replay)");
    expect(line).not.toMatch(/floor 0\.7\)/);
  });

  it("reports the measured ratio and the floor when the web was actually asked", () => {
    const thin = overlapReport(overlapOf(run([one, two]), run([two, three])), "live");

    expect(thin).toContain("0.33");
    expect(thin).toContain("1 of 3 identities shared");
    expect(thin).toContain(`floor ${String(OVERLAP_FLOOR)}`);
    expect(thin).toContain("below floor");
    expect(thin).not.toContain("skipped");

    const full = overlapReport(overlapOf(run([one, two]), run([two, one])), "live");

    expect(full).toContain("1.00");
    expect(full).toContain("ok");
  });
});
