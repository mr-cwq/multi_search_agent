import { describe, expect, it } from "vitest";

import { citationFor, createHarness, planAnswer, reportAnswer, startedOk } from "./support/harness.js";
import type { ScriptTurn } from "./support/harness.js";
import { degradedReasons } from "./support/log.js";
import { createOfflineWorld } from "./support/offline.js";

/**
 * The budget's one promise, from both sides of the reserve: a run that runs out of
 * money still ends with something a person can read, and the artifact itself says
 * what the run gave up — not only the log.
 *
 * The fixture moves the ledger on purpose. `gpt-4o-mini` charges $0.15 per million
 * input tokens and $0.60 per million output, so the token counts below look absurd
 * only because the price is small: 160k output tokens is 96 thousandths of a
 * dollar. Nothing here touches a production constant.
 */

const HOST = "budget.fixture.test";

/** Micro dollars at gpt-4o-mini's output price, as the token count that costs them. */
function outputTokens(microUsd: number): number {
  return (microUsd * 1_000) / 600;
}

function turn(text: string, microUsd = 0): ScriptTurn {
  return {
    text,
    usage:
      microUsd === 0
        ? { inputTokens: 120, outputTokens: 40 }
        : { inputTokens: 0, outputTokens: outputTokens(microUsd) },
  };
}

interface ReportArtifact {
  readonly title: string;
  readonly sections: readonly { readonly heading: string; readonly body: string }[];
  readonly metadata: { readonly degraded: readonly string[]; readonly costUsd: string };
}

describe("running out of budget", () => {
  it("spends past what it set aside for the report, and the log says so", async () => {
    const world = createOfflineWorld({ host: HOST });
    const harness = createHarness({
      world,
      // $0.40: a $0.096 plan leaves enough to set aside 1.5 × the report's $0.12
      // estimate, and then the report costs $0.192 — twelve thousandths over.
      budgetUsd: 0.4,
      maxRounds: 1,
      script: [turn(planAnswer(), 96_000), turn(reportAnswer(citationFor(HOST)), 192_000)],
    });

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("degraded");
    expect(degradedReasons(harness.events())).toEqual(["budget_overrun"]);

    const report = harness.report() as ReportArtifact | null;
    expect(report).not.toBeNull();
    // The artifact is written before the settlement, so it cannot name an overrun it
    // has not caused yet: the log is where the overrun is disclosed, and the report
    // carries the reasons the run already knew when synthesis started — none, here.
    // (The next case is the one where the artifact itself carries the reason.)
    expect(report?.metadata.degraded).toEqual([]);
    expect(report?.sections.length).toBeGreaterThan(0);
    // The report still states what it cost, which is the number that overran.
    expect(report?.metadata.costUsd).toBe("0.192000");
  });

  it("gives up the report rather than the rounds when the reserve does not fit", async () => {
    const world = createOfflineWorld({ host: HOST });
    const harness = createHarness({
      world,
      // $0.30, of which the plan spends $0.15: not enough to set aside $0.18 for a
      // report, so the money stays with the rounds and the report becomes a list.
      budgetUsd: 0.3,
      maxRounds: 2,
      script: [turn(planAnswer(), 150_000), turn(reportAnswer(citationFor(HOST)))],
    });

    const outcome = await startedOk(harness);

    expect(outcome.status).toBe("degraded");
    expect(degradedReasons(harness.events())).toEqual(["no_budget_for_synthesis"]);

    const report = harness.report() as ReportArtifact | null;
    expect(report?.metadata.degraded).toEqual(["no_budget_for_synthesis"]);
    // The checklist is written from what was read; no model was asked for it.
    expect(report?.sections.length).toBeGreaterThan(0);
    expect(harness.scriptCursor()).toBe(1);
  });
});
