import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createMemoryEvidenceStore } from "../src/adapters/memory/evidence-store.js";
import { createCircuitBreaker, circuitKeyOf } from "../src/application/circuit-breaker.js";
import { STEP_FETCH_BUDGET_MS } from "../src/application/fetch-budget.js";
import type { FetchPolicy, FetchedPage } from "../src/application/fetch-page.js";
import type { RetrievalMetrics } from "../src/application/retrieval-metrics.js";
import { retrieve } from "../src/application/retrieve.js";
import type { RetrieveDeps } from "../src/application/retrieve.js";
import { appError } from "../src/domain/errors.js";
import type { AppError } from "../src/domain/errors.js";
import { ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { SearchHit } from "../src/domain/search-hit.js";
import type { FetchTarget } from "../src/ports/fetch.js";

import { createFakeClock } from "./support/fake-clock.js";
import type { FakeClock } from "./support/fake-clock.js";

/**
 * The three ways one round gives up early, and what each of them is allowed to do
 * to the run.
 *
 * A source that is down stops being dialled; a page that would take longer than
 * what is left of the round is not dialled at all; and a round that ends with no
 * evidence is still a round the log can read. None of these is a crash, and the
 * suite says so by watching the seams the scheduler reads — the search port, the
 * fetcher's per-page policy, and the metrics.
 */

const SENTENCE =
  "FTS5 ranks documents by bm25 by default, and a column weight can make a title match outweigh a " +
  "body match, which is why a contentless table restates the row it is ranking.";

const IDENTITY = { source: "brave", endpoint: "https://search.fixture.test/v1/web/search" };

interface Rig {
  readonly clock: FakeClock;
  readonly deps: RetrieveDeps;
  readonly searched: string[];
  /** Every per-page policy the fetcher was handed, in order. */
  readonly pagePolicies: (FetchPolicy | undefined)[];
  readonly metrics: {
    readonly hits: number[];
    readonly failures: string[];
    readonly circuitOpen: number;
  };
}

interface RigOptions {
  /** What each query answers. Extra queries reuse the last entry. */
  readonly answers: readonly Result<readonly SearchHit[], AppError>[];
  /** How many hits each successful query answers with. */
  readonly hitsPerQuery?: number;
  /** How long each page fetch appears to take on the fake clock. */
  readonly pageMs?: number;
  /** Whether the port may say who it is. A fixture without an address cannot. */
  readonly identity?: boolean;
  readonly breaker?: ReturnType<typeof createCircuitBreaker> | undefined;
}

function rig(options: RigOptions): Rig {
  const clock = createFakeClock();
  const store = createMemoryEvidenceStore();
  const searched: string[] = [];
  const pagePolicies: (FetchPolicy | undefined)[] = [];
  const hitsPerQuery = options.hitsPerQuery ?? 1;
  const pageMs = options.pageMs ?? 0;
  const metrics = { hits: [] as number[], failures: [] as string[], circuitOpen: 0 };

  let call = 0;

  const target = (url: string): FetchTarget => ({
    url,
    scheme: "https",
    host: new URL(url).hostname,
    port: 443,
    addresses: ["127.0.0.1"],
  });

  const recording: RetrievalMetrics = {
    sourceHit: (hits: number) => {
      metrics.hits.push(hits);
    },
    sourceFail: (code) => {
      metrics.failures.push(code);
    },
    sourceCircuitOpen: () => {
      metrics.circuitOpen += 1;
    },
    fetchBytes: () => undefined,
    evidence: () => undefined,
  };

  const deps: RetrieveDeps = {
    rewriter: { rewrite: () => ok(["q"]) },
    search: {
      ...(options.identity === false ? {} : { identity: IDENTITY }),
      search: (query: string): Promise<Result<readonly SearchHit[], AppError>> => {
        searched.push(query);
        const answer = options.answers[Math.min(call, options.answers.length - 1)];
        call += 1;

        if (answer === undefined) {
          return Promise.resolve(ok([]));
        }

        if (!answer.ok) {
          return Promise.resolve(answer);
        }

        return Promise.resolve(
          ok(
            Array.from({ length: hitsPerQuery }, (_unused, index) => ({
              url: `https://pages.fixture.test/doc/${String(index)}`,
              title: `Fixture ${String(index)}`,
              snippet: SENTENCE.slice(0, 50),
              publishedAt: null,
            })),
          ),
        );
      },
    },
    resolve: (url: string) => Promise.resolve(ok(target(url))),
    fetcher: {
      fetch: (page, _signal, policy): Promise<Result<FetchedPage, AppError>> => {
        pagePolicies.push(policy);
        clock.advance(pageMs);

        return Promise.resolve(
          ok({
            url: page.url,
            status: 200,
            mediaType: "text/html",
            charset: "utf-8",
            text: `<html><body><p>${SENTENCE}</p></body></html>`,
            bytes: SENTENCE.length,
          }),
        );
      },
    },
    extractor: { extract: () => ({ title: "Fixture", blocks: [SENTENCE] }) },
    store,
    clock,
    hash: (text: string) => `hash-${String(text.length)}`,
    metrics: recording,
    ...(options.breaker === undefined ? {} : { breaker: options.breaker }),
  };

  return { clock, deps, searched, pagePolicies, metrics };
}

const QUERIES = ["q1", "q2", "q3", "q4", "q5"];

function timeout(): Result<readonly SearchHit[], AppError> {
  return { ok: false, error: appError("E_SEARCH_TIMEOUT", "the provider did not answer") };
}

describe("a source that stops answering", () => {
  it("stops being dialled after three consecutive failures, and the rest of the round is skipped", async () => {
    const harness = rig({ answers: [timeout(), timeout(), timeout()], breaker: createCircuitBreaker() });

    const run = await retrieve("why", QUERIES, harness.deps);

    // Three dials, not five: the last two queries never reached the port.
    assert.deepEqual(harness.searched, ["q1", "q2", "q3"]);
    assert.equal(harness.metrics.circuitOpen, 2);

    // The round still has an answer: a failure, named after the transport that
    // failed, which is what the scheduler turns into `round_failed`.
    assert.equal(run.ok, false);
    if (!run.ok) {
      assert.equal(run.error.code, "E_SEARCH_TIMEOUT");
    }
  });

  it("keeps dialling a fixture that cannot name itself", async () => {
    // No identity, no key, no circuit: a replay has no address to be down at, and
    // counting its failures per source would be inventing one.
    const harness = rig({
      answers: [timeout(), timeout(), timeout(), timeout(), timeout()],
      identity: false,
      breaker: createCircuitBreaker(),
    });

    await retrieve("why", QUERIES, harness.deps);

    assert.equal(harness.searched.length, 5);
    assert.equal(harness.metrics.circuitOpen, 0);
  });

  it("counts nothing against a source that answers, even with no hits", async () => {
    const breaker = createCircuitBreaker();
    // Fail, fail, answer-empty, fail, fail — never three in a row.
    const harness = rig({
      answers: [timeout(), timeout(), ok([]), timeout(), timeout()],
      breaker,
    });

    await retrieve("why", QUERIES, harness.deps);

    assert.equal(harness.metrics.circuitOpen, 0);
    assert.equal(breaker.allow(circuitKeyOf(IDENTITY)), true);
  });
});

describe("a round's fetch budget", () => {
  it("skips what is left of the round when the twenty seconds are spent", async () => {
    const harness = rig({
      answers: [ok([])],
      hitsPerQuery: 3,
      // Two pages take more than the whole budget between them.
      pageMs: 11_000,
    });

    const run = await retrieve("why", ["q1"], harness.deps, { chunk: { minLength: 40 } });

    assert.equal(run.ok, true);
    if (!run.ok) {
      return;
    }

    // Two pages dialled, the third skipped: eleven seconds of reading twice is
    // past twenty, and the skip says so instead of returning an error.
    assert.equal(harness.pagePolicies.length, 2);
    const skipped = run.value.skips.filter((skip) => skip.reason === "timeout");

    assert.equal(skipped.length, 1);
    assert.equal(skipped[0]?.code, "E_FETCH_TIMEOUT");
    assert.match(skipped[0]?.detail ?? "", new RegExp(String(STEP_FETCH_BUDGET_MS), "u"));
    // What was read before the budget ran out is still evidence.
    assert.equal(run.value.documents.length, 1);
  });

  it("presses the next page's timeout down to what is left of the budget", async () => {
    const harness = rig({ answers: [ok([])], hitsPerQuery: 2, pageMs: 15_000 });

    await retrieve("why", ["q1"], harness.deps);

    // The first page got its normal deadline; the second was given the 5 seconds
    // the round had left, because waiting the default 15 would overrun the round.
    assert.equal(harness.pagePolicies[0]?.timeoutMs, 15_000);
    assert.equal(harness.pagePolicies[1]?.timeoutMs, 5_000);
  });
});
