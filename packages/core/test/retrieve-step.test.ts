import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { sha256Hex } from "../src/adapters/ids/hash.js";
import { createMemoryEvidenceStore } from "../src/adapters/memory/evidence-store.js";
import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createMemoryStepOutputStore } from "../src/adapters/memory/step-output-store.js";
import { createDeterministicRewriter } from "../src/adapters/rewrite/deterministic.js";
import type { FetchedPage } from "../src/application/fetch-page.js";
import { runRetrieveStep } from "../src/application/retrieve-step.js";
import type { RetrieveStepDeps } from "../src/application/retrieve-step.js";
import type { RetrieveDeps } from "../src/application/retrieve.js";
import { appError } from "../src/domain/errors.js";
import type { AppError } from "../src/domain/errors.js";
import { err, ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import { STEP_KINDS } from "../src/domain/run.js";
import { inputHashOf } from "../src/domain/step-key.js";
import type { SearchHit } from "../src/domain/search-hit.js";
import type { EvidenceStore } from "../src/ports/evidence-store.js";
import type { RunStore } from "../src/ports/run-store.js";
import type { StepOutputStore } from "../src/ports/step-output-store.js";
import { createFakeClock } from "./support/fake-clock.js";

/**
 * One retrieval round as a Step: the events it writes, the artifact it leaves,
 * and what a second attempt at the same round does.
 *
 * The retrieval itself is not what this suite is about, so the search leg answers
 * from a table and the fetch leg serves one fixed page. Everything else — the log,
 * the side table, the evidence store — is the real thing.
 */

const ORIGIN = "https://fixture.test";
const QUESTION = "how does fts5 rank";
const SENTENCE =
  "FTS5 ranks documents by bm25 by default, and the rank can be weighted per column so a title match " +
  "can outweigh a body match. The rank column is recomputed on every write of the index, which is why " +
  "an insert into a contentless table has to restate the row it is ranking.";

type SearchAnswer = (query: string) => Result<readonly SearchHit[], AppError>;
type FetchAnswer = (url: string) => Result<FetchedPage, AppError>;

interface Harness {
  readonly deps: RetrieveStepDeps;
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly evidence: EvidenceStore;
  readonly runId: string;
  readonly searches: string[];
}

function hitsFor(query: string): Result<readonly SearchHit[], AppError> {
  return ok([
    { url: `${ORIGIN}/one?q=${encodeURIComponent(query)}`, title: "FTS5 ranking", snippet: "bm25", publishedAt: null },
  ]);
}

function pageFor(url: string): Result<FetchedPage, AppError> {
  return ok({
    url,
    status: 200,
    mediaType: "text/html",
    charset: "utf-8",
    text: `<html><head><title>FTS5 ranking</title></head><body><p>${SENTENCE}</p></body></html>`,
    bytes: 120,
  });
}

interface HarnessOptions {
  readonly search?: SearchAnswer;
  readonly fetch?: FetchAnswer;
  readonly signal?: AbortSignal;
}

function harness(options: HarnessOptions = {}): Harness {
  const runs = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();
  const evidence = createMemoryEvidenceStore();
  const searches: string[] = [];
  const clock = createFakeClock();
  const search = options.search ?? hitsFor;
  const fetchPage = options.fetch ?? pageFor;

  const created = runs.createRun({
    id: "run_retrieve_step",
    question: QUESTION,
    status: "queued",
    createdAt: clock.now(),
    constraints: { maxRounds: 2, budgetUsd: 0.3 },
  });
  expect(created.ok).toBe(true);

  const retrieval: RetrieveDeps = {
    rewriter: createDeterministicRewriter(),
    search: {
      search: (query) => {
        searches.push(query);

        return Promise.resolve(search(query));
      },
    },
    resolve: (url) =>
      Promise.resolve(
        ok({ url, scheme: "https" as const, host: "fixture.test", port: 443, addresses: ["127.0.0.1"] }),
      ),
    fetcher: {
      fetch: (target) => Promise.resolve(fetchPage(target.url)),
    },
    extractor: {
      extract: () => ({ title: "FTS5 ranking", blocks: [SENTENCE] }),
    },
    store: evidence,
    clock,
    hash: sha256Hex,
  };

  return {
    runs,
    outputs,
    evidence,
    runId: "run_retrieve_step",
    searches,
    deps: {
      runs,
      outputs,
      retrieval,
      clock,
      hash: sha256Hex,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  };
}

const INPUT = { queries: ["fts5 ranking", "fts5 bm25"], upstreamHash: "plan_hash_1" };

/** The digest {@link runRetrieveStep} will compute for `INPUT` at `round`. */
function hashFor(round: number): string {
  const hashed = inputHashOf(
    { kind: "retrieve", round, upstreamHash: INPUT.upstreamHash, params: { queries: INPUT.queries, params: null } },
    sha256Hex,
  );

  assert.ok(hashed.ok);

  return hashed.value;
}

function eventsOf(h: Harness) {
  const listed = h.runs.listEvents(h.runId);

  expect(listed.ok).toBe(true);

  return listed.ok ? listed.value : [];
}

function payloadOf(h: Harness, stepId: string): { documents: readonly { id: string }[]; evidence: readonly { id: string }[] } {
  const stored = h.outputs.get(h.runId, stepId);

  expect(stored.ok).toBe(true);
  if (!stored.ok) {
    throw stored.error;
  }

  return stored.value.payload as { documents: readonly { id: string }[]; evidence: readonly { id: string }[] };
}

describe("a retrieval round as a step", () => {
  it("names the kind after what the step does, not after one of its legs", () => {
    // ADR-0006: one step is one round, so the leg kinds are gone.
    assert.deepEqual([...STEP_KINDS], ["plan", "retrieve", "synthesize", "support-gate"]);
  });

  it("stores the retrieval in the side table and puts its digest in the event", async () => {
    const h = harness();

    const outcome = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);

    expect(outcome.ok, outcome.ok ? "" : `${outcome.error.code}: ${outcome.error.message}`).toBe(true);
    if (!outcome.ok) {
      return;
    }

    expect(outcome.value.outcome).toBe("succeeded");
    expect(outcome.value.evidenceCount).toBeGreaterThan(0);

    const stored = h.outputs.get(h.runId, outcome.value.step.id);
    expect(stored.ok).toBe(true);
    if (!stored.ok) {
      return;
    }
    expect(outcome.value.outputHash).toBe(stored.value.outputHash);

    expect(eventsOf(h).map((event) => event.payload.type)).toEqual([
      "run.created",
      "step.created",
      "step.status",
      "step.ended",
    ]);

    const ended = eventsOf(h).at(-1);
    assert.ok(ended !== undefined);
    expect(ended.payload.type).toBe("step.ended");
    if (ended.payload.type === "step.ended") {
      expect(ended.payload.outcome).toBe("succeeded");
      expect(ended.payload.outputHash).toBe(stored.value.outputHash);
    }
  });

  it("hashes the round and what it was derived from, so two rounds are two steps", async () => {
    const first = harness();
    const second = harness();
    const again = harness();

    const one = await runRetrieveStep({ runId: first.runId, round: 1, ...INPUT }, first.deps);
    const two = await runRetrieveStep({ runId: second.runId, round: 2, ...INPUT }, second.deps);
    const other = await runRetrieveStep(
      { runId: again.runId, round: 1, ...INPUT, upstreamHash: "plan_hash_2" },
      again.deps,
    );

    assert.ok(one.ok && two.ok && other.ok);
    if (!one.ok || !two.ok || !other.ok) {
      return;
    }

    expect(two.value.step.id).not.toBe(one.value.step.id);
    expect(one.value.step.inputHash).not.toBe(two.value.step.inputHash);
    expect(other.value.step.inputHash).not.toBe(one.value.step.inputHash);
  });

  it("does not store a second document for a URL it already holds", async () => {
    const h = harness();

    const first = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);
    const second = await runRetrieveStep({ runId: h.runId, round: 2, ...INPUT }, h.deps);

    assert.ok(first.ok && second.ok);
    if (!first.ok || !second.ok) {
      return;
    }

    const one = payloadOf(h, first.value.step.id);
    const two = payloadOf(h, second.value.step.id);

    // Two rounds over the same URL: one document, one passage, filed once.
    expect(two.documents.map((document) => document.id)).toEqual(one.documents.map((document) => document.id));
    expect(two.evidence.map((passage) => passage.id)).toEqual(one.evidence.map((passage) => passage.id));
    const documentId = one.documents[0]?.id;
    assert.ok(documentId !== undefined);
    const passages = h.evidence.listEvidence(documentId);
    expect(passages.ok && passages.value).toHaveLength(1);
  });

  it("short-circuits a round that already succeeded at the same input, and charges nothing twice", async () => {
    const h = harness();

    const first = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);
    const before = eventsOf(h).length;
    const searchesBefore = h.searches.length;

    const again = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);

    assert.ok(first.ok && again.ok);
    if (!first.ok || !again.ok) {
      return;
    }

    expect(again.value.shortCircuited).toBe(true);
    expect(again.value.outcome).toBe("succeeded");
    expect(again.value.outputHash).toBe(first.value.outputHash);
    // The counts come off the artifact, so a reader of the second call sees the
    // round it was answered from rather than zeros.
    expect(again.value.evidenceCount).toBe(first.value.evidenceCount);
    expect(eventsOf(h).length).toBe(before);
    expect(h.searches.length).toBe(searchesBefore);
  });

  it("records a round whose every candidate was skipped as skipped, with a reason a person can read", async () => {
    const h = harness({
      fetch: (url) => err(appError("E_FETCH_FAILED", "the page answered 404", { reason: "http_error", target: url })),
    });

    const outcome = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }

    expect(outcome.value.outcome).toBe("skipped");
    expect(outcome.value.evidenceCount).toBe(0);
    expect(outcome.value.detail ?? "").toMatch(/2 candidates/u);

    const ended = eventsOf(h).at(-1);
    assert.ok(ended !== undefined);
    if (ended.payload.type === "step.ended") {
      expect(ended.payload.outcome).toBe("skipped");
    }
  });

  it("records a round the source returned nothing for as skipped too, never as failed", async () => {
    const h = harness({ search: () => ok([]) });

    const outcome = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.outcome).toBe("skipped");
      expect(outcome.value.detail ?? "").toMatch(/no candidate/u);
    }
  });

  it("ends as failed with the code when the retrieval itself faulted", async () => {
    const h = harness({ search: () => err(appError("E_SEARCH_FAILED", "the source refused every query")) });

    const outcome = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }

    expect(outcome.value.outcome).toBe("failed");
    expect(outcome.value.code).toBe("E_SEARCH_FAILED");

    const ended = eventsOf(h).at(-1);
    assert.ok(ended !== undefined);
    if (ended.payload.type === "step.ended") {
      expect(ended.payload.outcome).toBe("failed");
      expect(ended.payload.code).toBe("E_SEARCH_FAILED");
    }
  });

  it("ends as failed with E_CANCELLED when the signal fired before the round", async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness({ signal: controller.signal });

    const outcome = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }

    expect(outcome.value.outcome).toBe("failed");
    expect(outcome.value.code).toBe("E_CANCELLED");
  });

  it("carries the caller's cancellation through the whole round, not just to its first leg", async () => {
    const controller = new AbortController();
    const h = harness({
      signal: controller.signal,
      search: (query) => {
        // The abort lands after the round has begun, so the check at entry cannot
        // be what saves it.
        controller.abort();

        return hitsFor(query);
      },
    });

    const outcome = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }

    expect(outcome.value.outcome).toBe("failed");
    expect(outcome.value.code).toBe("E_CANCELLED");
    // Cancelled means nothing worth resuming was left behind.
    expect(h.outputs.get(h.runId, "retrieve-r1").ok).toBe(false);
  });

  it("does not write a succeeded event when the artifact could not be stored", async () => {
    const h = harness();
    const refusing: StepOutputStore = {
      ...h.outputs,
      put: () => err(appError("E_STORE_CONFLICT", "the side table refused the write")),
    };

    const outcome = await runRetrieveStep(
      { runId: h.runId, round: 1, ...INPUT },
      { ...h.deps, outputs: refusing },
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }

    // The artifact goes first, so a failure leaves no event claiming it exists.
    expect(outcome.value.outcome).toBe("failed");
    expect(outcome.value.code).toBe("E_STORE_CONFLICT");

    const ends = eventsOf(h).filter((event) => event.payload.type === "step.ended");
    expect(ends).toHaveLength(1);
    const only = ends[0];
    assert.ok(only !== undefined);
    if (only.payload.type === "step.ended") {
      expect(only.payload.outcome).toBe("failed");
      expect(only.payload.outputHash).toBeUndefined();
    }
  });

  it("refuses a round the log says is already in flight, instead of starting a second one", async () => {
    const h = harness();
    const at = h.deps.clock.now();
    const inputHash = hashFor(1);

    const created = h.runs.appendEvent(h.runId, {
      eventId: "evt_manual_created",
      at,
      payload: {
        type: "step.created",
        step: {
          id: "retrieve-r1",
          runId: h.runId,
          kind: "retrieve",
          inputHash,
          status: "pending",
          attempts: 1,
          createdAt: at,
        },
      },
    });
    const running = h.runs.appendEvent(h.runId, {
      eventId: "evt_manual_running",
      at,
      payload: { type: "step.status", stepId: "retrieve-r1", status: "running", attempts: 1 },
    });

    assert.ok(created.ok && running.ok);

    const outcome = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);

    // Two workers on one round would both fetch, both charge and both write the
    // artifact. Only the resume path, which can prove the holder is gone, may end
    // this attempt (ADR-0007).
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_STORE_CONFLICT");
      expect(outcome.error.details?.["reason"]).toBe("step_in_flight");
    }
    expect(h.searches).toHaveLength(0);
  });

  it("takes the attempt a retry declared, without claiming to create the step again", async () => {
    const h = harness({ search: () => err(appError("E_SEARCH_FAILED", "the source refused every query")) });

    const first = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, h.deps);
    assert.ok(first.ok);

    // #36 owns the decision to retry; this step only has to honour it.
    const retried = h.runs.appendEvent(h.runId, {
      eventId: "evt_manual_retried",
      at: h.deps.clock.now(),
      payload: {
        type: "step.retried",
        stepId: "retrieve-r1",
        attempt: 2,
        retryClass: "transport",
        delayMs: 0,
        cause: "the source refused every query",
      },
    });
    assert.ok(retried.ok);

    const again = await runRetrieveStep({ runId: h.runId, round: 1, ...INPUT }, {
      ...h.deps,
      retrieval: { ...h.deps.retrieval, search: { search: (query) => Promise.resolve(hitsFor(query)) } },
    });

    expect(again.ok, again.ok ? "" : `${again.error.code}: ${again.error.message}`).toBe(true);
    if (!again.ok) {
      return;
    }

    expect(again.value.outcome).toBe("succeeded");
    expect(again.value.step.attempts).toBe(2);

    const creates = eventsOf(h).filter((event) => event.payload.type === "step.created");
    expect(creates).toHaveLength(1);
  });

  it("refuses a round number that is not a round", async () => {
    const h = harness();

    const outcome = await runRetrieveStep({ runId: h.runId, round: 0, ...INPUT }, h.deps);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_INPUT_INVALID_VALUE");
    }
  });

  it("reports an unknown run instead of writing a step into nowhere", async () => {
    const h = harness();

    const outcome = await runRetrieveStep({ runId: "run_nobody", round: 1, ...INPUT }, h.deps);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_STORE_NOT_FOUND");
    }
  });
});
