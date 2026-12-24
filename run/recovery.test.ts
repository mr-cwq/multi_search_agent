import { describe, expect, it } from "vitest";

import { REPORT_STEP_KIND } from "../packages/core/src/domain/outcome.js";
import { publishedReportFrom } from "../packages/core/src/domain/report.js";
import type { Report } from "../packages/core/src/domain/report.js";

import { createHarness, planAnswer, startedOk } from "./support/harness.js";
import type { Harness, ScriptTurn } from "./support/harness.js";
import { createOfflineWorld } from "./support/offline.js";

/**
 * The refusal that is not a failure: the gate stopped more than 30% of a draft, so
 * the run read one more round and answered again (ADR-0022).
 *
 * Read from the outside, the way an operator would: two judgements in the log, two
 * reports in the store, and the one a reader is handed is the newer.
 */

const HOST = "recovery.fixture.test";

function turn(text: string, usage = { inputTokens: 120, outputTokens: 40 }): ScriptTurn {
  return { text, usage };
}

/** A claim the block supports: the first passage of the first page read. */
function supported(text: string): { text: string; cites: number[] } {
  return { text, cites: [1] };
}

/**
 * A claim no line of the block supports. `99` is deliberately past the end: the
 * gate refuses it as `missing_evidence`, which is what "the model said too much"
 * looks like from here.
 */
function refused(text: string): { text: string; cites: number[] } {
  return { text, cites: [99] };
}

/** Five claims, two of them unsupported: 40% refused, and three claims left standing. */
function refusedDraft(): string {
  return JSON.stringify({
    title: "How FTS5 ranks",
    sections: [
      {
        title: "How the rank is computed",
        claims: [
          supported("FTS5 ranks documents by bm25 by default."),
          supported("A column weight can make a title match outweigh a body match."),
          supported("The rank is recomputed on every write."),
          refused("A contentless table never restates the row it ranks."),
          refused("An external-content table keeps its own copy of the text."),
        ],
      },
    ],
  });
}

/** The revision: three claims, every one of them resting on a line that exists. */
function revisedDraft(): string {
  return JSON.stringify({
    title: "How FTS5 ranks",
    sections: [
      {
        title: "How the rank is computed",
        claims: [
          supported("FTS5 ranks documents by bm25 by default."),
          supported("A column weight can make a title match outweigh a body match."),
          supported("The rank is recomputed on every write."),
        ],
      },
      {
        title: "What the weights change",
        claims: [supported("A contentless table restates the row it is ranking.")],
      },
    ],
  });
}

function harnessFor(script: readonly ScriptTurn[]): Harness {
  const world = createOfflineWorld({ host: HOST });
  // One passage from one page is enough here, so the reading loop stops at round 1
  // and the round the recovery opens is genuinely the second one.
  return createHarness({
    world,
    maxRounds: 2,
    budgetUsd: 1,
    corroboration: { minEvidence: 1, minDocuments: 1 },
    script,
  });
}

function reportAt(harness: Harness, stepId: string): Report | null {
  const stored = harness.outputs.get(harness.runId, stepId);
  if (!stored.ok) {
    return null;
  }

  const published = publishedReportFrom(stored.value);

  return published.ok ? published.value : null;
}

function keptOf(report: Report | null): number {
  return report === null ? 0 : report.sections.reduce((total, section) => total + section.claims.length, 0);
}

describe("a run the gate refused too much of", () => {
  it("reads one more round, answers again, and hands a reader the revision", async () => {
    const harness = harnessFor([turn(planAnswer()), turn(refusedDraft()), turn(revisedDraft())]);

    const outcome = await startedOk(harness);
    const steps = harness.runs.getRun(harness.runId);
    expect(steps.ok).toBe(true);

    const named = steps.ok ? steps.value.steps.map((step) => step.id) : [];
    // Two passes at the report, side by side: the first is not rewritten, the
    // revision is a second step of the same kind.
    expect(named).toContain(REPORT_STEP_KIND);
    expect(named).toContain(`${REPORT_STEP_KIND}-r2`);
    expect(named).toContain("synthesize-r2");
    expect(outcome.rounds).toBe(2);

    const first = reportAt(harness, REPORT_STEP_KIND);
    const revision = reportAt(harness, `${REPORT_STEP_KIND}-r2`);
    // The point of the exercise: the revision kept more than the draft did.
    expect(keptOf(first)).toBe(3);
    expect(keptOf(revision)).toBe(4);
    expect(keptOf(first)).toBeLessThan(keptOf(revision));

    const handed = harness.report();
    expect(keptOf(handed)).toBe(4);
    // Nothing was given up: the reading fixed it, so the run has nothing to confess.
    expect(outcome.status).toBe("succeeded");
    expect(outcome.degraded).toEqual([]);
    expect(harness.scriptCursor()).toBe(3);
  });
});
