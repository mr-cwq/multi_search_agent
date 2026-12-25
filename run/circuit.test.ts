import { describe, expect, it } from "vitest";

import type { RetrievalMetrics } from "../packages/core/src/application/retrieval-metrics.js";
import { appError } from "../packages/core/src/domain/errors.js";
import type { AppError } from "../packages/core/src/domain/errors.js";
import { ok } from "../packages/core/src/domain/result.js";
import type { Result } from "../packages/core/src/domain/result.js";
import type { SearchHit } from "../packages/core/src/domain/search-hit.js";

import { createHarness, planAnswer, reportAnswer, startedOk } from "./support/harness.js";
import type { ScriptTurn } from "./support/harness.js";
import { degradedReasons, endedSteps } from "./support/log.js";
import { createOfflineWorld } from "./support/offline.js";

/**
 * A source that is down, from the run's side: it stops being asked, the round that
 * asked anyway is a round that found nothing, and the run still publishes what the
 * earlier round read.
 *
 * The failures are put in through the search port — the same "timed out" the Brave
 * adapter returns — because the circuit is a decision about the port and not about a
 * socket. What the case then reads is the ordinary log, which has to say
 * `round_failed` once and go on publishing.
 */

const HOST = "circuit.fixture.test";

function turn(text: string): ScriptTurn {
  return { text, usage: { inputTokens: 120, outputTokens: 40 } };
}

function hit(url: string): Result<readonly SearchHit[], AppError> {
  return ok([{ url, title: "Fixture page", snippet: "fts5 ranks by bm25", publishedAt: null }]);
}

function timedOut(): Result<readonly SearchHit[], AppError> {
  return { ok: false, error: appError("E_SEARCH_TIMEOUT", "the provider did not answer") };
}

interface Counted extends RetrievalMetrics {
  readonly circuitOpens: { count: number };
}

function counting(): Counted {
  const circuitOpens = { count: 0 };

  return {
    circuitOpens,
    sourceHit: () => undefined,
    sourceFail: () => undefined,
    sourceCircuitOpen: () => {
      circuitOpens.count += 1;
    },
    fetchBytes: () => undefined,
    evidence: () => undefined,
  };
}

describe("a source that is down", () => {
  it("stops being asked, and the run still publishes what it read", async () => {
    const metrics = counting();
    const origin = `https://${HOST}`;
    const world = createOfflineWorld({
      host: HOST,
      metrics,
      // Round one: the first query answers, the next two time out — two failures in
      // a row. Round two: one more timeout reaches the third, and the two queries
      // behind it are never dialled.
      searchAnswers: [
        hit(`${origin}/doc/0`),
        timedOut(),
        timedOut(),
        timedOut(),
      ],
    });

    const harness = createHarness({
      world,
      maxRounds: 2,
      script: [turn(planAnswer()), turn(reportAnswer())],
    });

    const outcome = await startedOk(harness);

    // Four dials for six queries: the last two of round two were skipped, and the
    // scheduling retries behind that failure were skipped too.
    expect(world.searches).toHaveLength(4);
    expect(metrics.circuitOpens.count).toBeGreaterThan(0);

    // The round that met the open circuit found nothing, and said so the way an
    // empty round always says it. One degrade, from the round — not from the
    // circuit, which is not a thing the run gave up.
    expect(degradedReasons(harness.events())).toEqual(["round_failed"]);

    // The run went on past the failed round: it reported from what round one read.
    const steps = endedSteps(harness.events());

    expect(steps).toContain("retrieve-r2:failed");
    expect(steps).toContain("synthesize:succeeded");
    expect(steps).toContain("support-gate:succeeded");

    // And the run is not a failure: the report it publishes is the first round's.
    expect(outcome.status).toBe("degraded");
    expect(harness.report()).not.toBeNull();
  });
});
