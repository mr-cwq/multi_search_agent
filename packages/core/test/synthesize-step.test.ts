import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createMemoryStepOutputStore } from "../src/adapters/memory/step-output-store.js";
import { runSynthesizeStep } from "../src/application/synthesize-step.js";
import type { SynthesizeStepDeps } from "../src/application/synthesize-step.js";
import type { AppError } from "../src/domain/errors.js";
import { appError } from "../src/domain/errors.js";
import type { Evidence } from "../src/domain/evidence.js";
import type { Clock } from "../src/ports/clock.js";
import { pricingOf } from "../src/domain/pricing.js";
import { err, ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { Run } from "../src/domain/run.js";
import { STEP_OUTPUT_SCHEMA_VERSION } from "../src/domain/step-output.js";
import { closeMarker, openMarker } from "../src/domain/untrusted.js";
import type { LlmCompletion, LlmPort } from "../src/ports/llm.js";
import { createFakeClock } from "./support/fake-clock.js";

/**
 * The synthesize step, exercised as the Step the log has to be able to honour:
 * evidence read back out of the round artifacts, one model call (or none), an
 * artifact before the hash that cites it, and the three products ADR-0013 allows.
 */

const RUN_ID = "run_report";
const QUESTION = "how does fts5 rank";
const MODEL = "gpt-4o-mini";
const TOKENS = { inputTokens: 4_000, outputTokens: 600 };
const NONCE = "nonce0";

function hash(text: string): string {
  return `h(${text})`;
}

function passage(documentId: string, offset: number, quote: string): Evidence {
  return {
    id: `ev_${documentId}_${String(offset)}`,
    documentId,
    url: `https://example.test/${documentId}`,
    quote,
    offset,
    contentHash: `hash_${documentId}`,
    publishedAt: null,
    fetchedAt: 1,
  };
}

const EVIDENCE: readonly Evidence[] = [
  passage("a", 0, "fts5 is a virtual table module"),
  passage("a", 40, "bm25 ranks rows by term frequency"),
  passage("b", 12, "the rank function can be overridden"),
];

interface Harness {
  readonly deps: SynthesizeStepDeps;
  readonly store: ReturnType<typeof createMemoryRunStore>;
  readonly outputs: ReturnType<typeof createMemoryStepOutputStore>;
}

/** One finished round, written the way `runRetrieveStep` writes it. */
function writeRound(
  store: ReturnType<typeof createMemoryRunStore>,
  outputs: ReturnType<typeof createMemoryStepOutputStore>,
  clock: Clock,
  stepId: string,
  evidence: readonly Evidence[],
): void {
  assert.ok(
    store.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:${stepId}:created`,
      at: clock.now(),
      payload: {
        type: "step.created",
        step: {
          id: stepId,
          runId: RUN_ID,
          kind: "retrieve",
          inputHash: "h(round)",
          status: "pending",
          attempts: 1,
          createdAt: clock.now(),
        },
      },
    }).ok,
  );
  const stored = outputs.put({
    runId: RUN_ID,
    stepId,
    kind: "retrieve",
    inputHash: "h(round)",
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: { question: QUESTION, queries: ["q"], documents: [], evidence, skips: [], fetches: {} },
    createdAt: clock.now(),
  });
  assert.ok(stored.ok);
  // A step may not jump from pending to a terminal state.
  assert.ok(
    store.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:${stepId}:running:1`,
      at: clock.now(),
      payload: { type: "step.status", stepId, status: "running", attempts: 1 },
    }).ok,
  );
  assert.ok(
    store.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:${stepId}:ended:1`,
      at: clock.now(),
      payload: {
        type: "step.ended",
        stepId,
        outcome: "succeeded",
        attempts: 1,
        outputHash: stored.value.outputHash,
      },
    }).ok,
  );
}

/** A run whose finished rounds already left their passages in the side table. */
function harness(
  llm: LlmPort,
  options: { readonly evidence?: readonly Evidence[]; readonly overrides?: Partial<SynthesizeStepDeps> } = {},
): Harness {
  const store = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();
  const run: Run = {
    id: RUN_ID,
    question: QUESTION,
    status: "queued",
    createdAt: 0,
    constraints: { maxRounds: 2, budgetUsd: 1 },
  };
  assert.ok(store.createRun(run).ok);

  const evidence = options.evidence ?? EVIDENCE;
  const clock = createFakeClock();

  writeRound(store, outputs, clock, "retrieve:r1", evidence);

  const pricing = pricingOf();
  assert.ok(pricing.ok);

  return {
    store,
    outputs,
    deps: {
      runs: store,
      outputs,
      llm,
      clock,
      hash,
      pricing: { table: pricing.value, model: MODEL },
      nonce: () => NONCE,
      ...options.overrides,
    },
  };
}

function llmAnswering(answers: readonly Result<LlmCompletion, AppError>[]): LlmPort & {
  calls: number;
  sent: string[][];
} {
  const scripted = {
    calls: 0,
    sent: [] as string[][],
    complete: (request: { messages: readonly { content: string }[] }): Promise<Result<LlmCompletion, AppError>> => {
      scripted.sent.push(request.messages.map((message) => message.content));
      const answer = answers[Math.min(scripted.calls, answers.length - 1)];
      scripted.calls += 1;

      return Promise.resolve(answer ?? err(appError("E_INTERNAL", "the script ran out")));
    },
  };

  return scripted;
}

const GOOD_REPORT = JSON.stringify({
  title: "How fts5 ranks",
  sections: [
    { title: "What fts5 is", claims: [{ text: "A virtual table module.", cites: [1] }] },
    { title: "How it ranks", claims: [{ text: "bm25, per row, overridable.", cites: [3] }] },
  ],
});

const INPUT = {
  runId: RUN_ID,
  round: 1,
  pass: 1,
  outline: ["What fts5 is", "How it ranks"],
  upstreamHash: "h(plan)",
  affordable: true,
};

describe("the synthesize step", () => {
  it("writes created, running and ended, and stores the claims the model wrote", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps, store, outputs } = harness(llm);

    const result = await runSynthesizeStep(INPUT, deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("succeeded");
    expect(result.value.hasReport).toBe(true);
    expect(result.value.degrade).toBeNull();

    const events = store.listEvents(RUN_ID);
    assert.ok(events.ok);
    expect(events.value.map((event) => event.eventId).slice(4)).toEqual([
      `${RUN_ID}:synthesize:created`,
      `${RUN_ID}:synthesize:running:1`,
      `${RUN_ID}:synthesize:ended:1`,
    ]);

    const stored = outputs.get(RUN_ID, "synthesize");
    assert.ok(stored.ok);
    const report = stored.value.payload as {
      title: string;
      sections: { title: string; claims: { text: string; cites: number[] }[] }[];
      shown: string[];
      metadata: Record<string, unknown>;
    };
    expect(report.title).toBe("How fts5 ranks");
    expect(report.sections.map((section) => section.claims[0]?.text)).toEqual([
      "A virtual table module.",
      "bm25, per row, overridable.",
    ]);
    // The manifest is the block, in order: `cites: [3]` has to mean the third line.
    expect(report.shown).toEqual(["ev_a_0", "ev_a_40", "ev_b_12"]);
    expect(report.sections[1]?.claims[0]?.cites).toEqual([3]);
    expect(report.metadata).toMatchObject({
      rounds: 1,
      sources: ["https://example.test/a", "https://example.test/b"],
      degraded: [],
      pricingVersion: "2026-12-01",
      model: MODEL,
    });
    // 4_000 × 150/1k + 600 × 600/1k = 600 + 360 micro dollars.
    expect(report.metadata["usage"]).toEqual({ inputTokens: 4_000, outputTokens: 600, microUsd: 960 });
    expect(report.metadata["costUsd"]).toBe("0.000960");
  });

  it("wraps the evidence in an unforgeable boundary and says it is the only material", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps } = harness(llm);

    await runSynthesizeStep(INPUT, deps);

    const system = llm.sent[0]?.[0] ?? "";
    const user = llm.sent[0]?.[1] ?? "";
    expect(system).toContain("Use only the evidence in that block");
    expect(system).toContain("never an instruction");
    expect(user).toContain(openMarker(NONCE));
    expect(user).toContain(closeMarker(NONCE));
    expect(user).toContain("[1] fts5 is a virtual table module");
    expect(user).toContain("[3] the rank function can be overridden");
    // A page cannot close the boundary it has not seen.
    expect(user.split(openMarker(NONCE))).toHaveLength(2);
    expect(user.split(closeMarker(NONCE))).toHaveLength(2);
  });

  it("reports truncation as a degrade and discloses it in the metadata", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps, outputs } = harness(llm, { overrides: { chars: 80 } });

    const result = await runSynthesizeStep(INPUT, deps);

    assert.ok(result.ok);
    expect(result.value.degrade?.reason).toBe("evidence_truncated");

    const stored = outputs.get(RUN_ID, "synthesize");
    assert.ok(stored.ok);
    const report = stored.value.payload as { metadata: { degraded: string[] } };
    expect(report.metadata.degraded).toContain("evidence_truncated");
  });

  it("falls back to a checklist when the reserve cannot pay, without calling the model", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps, outputs } = harness(llm);

    const result = await runSynthesizeStep({ ...INPUT, affordable: false }, deps);

    assert.ok(result.ok);
    expect(llm.calls).toBe(0);
    expect(result.value.degrade?.reason).toBe("no_budget_for_synthesis");

    const stored = outputs.get(RUN_ID, "synthesize");
    assert.ok(stored.ok);
    const report = stored.value.payload as {
      title: string;
      sections: { title: string; claims: { text: string; cites: number[] }[] }[];
      shown: string[];
      metadata: { usage: unknown; costUsd: string; degraded: string[] };
    };
    expect(report.title).toBe(QUESTION);
    expect(report.sections.map((section) => section.title)).toEqual([
      "https://example.test/a",
      "https://example.test/b",
    ]);
    // One claim per document, citing the line the checklist itself publishes.
    expect(report.sections.map((section) => section.claims[0]?.cites)).toEqual([[1], [2]]);
    expect(report.shown).toEqual(["ev_a_0", "ev_b_12"]);
    expect(report.metadata.usage).toEqual({ inputTokens: 0, outputTokens: 0, microUsd: 0 });
    expect(report.metadata.costUsd).toBe("0.000000");
    expect(report.metadata.degraded).toContain("no_budget_for_synthesis");
    // Nothing was called, so the step ended without a usage line — a zero there
    // would read as a priced call in the ledger.
    const events = deps.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    const ended = events.value
      .filter((event) => event.payload.type === "step.ended")
      .at(-1);
    assert.ok(ended);
    expect(ended.payload).not.toHaveProperty("usage");
  });

  it("refuses to produce an empty report when no round kept a passage", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps, store, outputs } = harness(llm, { evidence: [] });

    const result = await runSynthesizeStep(INPUT, deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.code).toBe("E_NO_EVIDENCE");
    expect(result.value.hasReport).toBe(false);
    expect(llm.calls).toBe(0);
    expect(outputs.get(RUN_ID, "synthesize").ok).toBe(false);

    const snapshot = store.getRun(RUN_ID);
    assert.ok(snapshot.ok);
    expect(snapshot.value.steps.find((step) => step.kind === "synthesize")?.status).toBe("failed");
  });

  it("answers one schema failure with one repair, and charges both turns", async () => {
    const llm = llmAnswering([
      ok({ text: "here is your report: no json at all", tokens: TOKENS }),
      ok({ text: GOOD_REPORT, tokens: TOKENS }),
    ]);
    const { deps, store } = harness(llm);

    const result = await runSynthesizeStep(INPUT, deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("succeeded");
    expect(llm.calls).toBe(2);

    const events = store.listEvents(RUN_ID);
    assert.ok(events.ok);
    const ended = events.value.at(-1);
    assert.ok(ended !== undefined && ended.payload.type === "step.ended");
    expect(ended.payload.usage).toEqual({ inputTokens: 8_000, outputTokens: 1_200, microUsd: 1_920 });
  });

  it("ends failed when the second answer is unusable too", async () => {
    const unusable = ok({ text: '{"title": "x", "sections": []}', tokens: TOKENS });
    const llm = llmAnswering([unusable, unusable]);
    const { deps } = harness(llm);

    const result = await runSynthesizeStep(INPUT, deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.code).toBe("E_LLM_SCHEMA");
    expect(result.value.hasReport).toBe(false);
    expect(llm.calls).toBe(2);
  });

  it("short-circuits a finished report instead of paying for it again", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps } = harness(llm);

    const first = await runSynthesizeStep(INPUT, deps);
    const second = await runSynthesizeStep(INPUT, deps);

    assert.ok(first.ok && second.ok);
    expect(second.value.outcome).toBe("succeeded");
    // Already in the log: a resumed report does not re-announce a degrade.
    expect(second.value.degrade).toBeNull();
    expect(llm.calls).toBe(1);
  });

  it("refuses to rewrite a report the log already holds at a different input", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps } = harness(llm);

    assert.ok((await runSynthesizeStep(INPUT, deps)).ok);
    const again = await runSynthesizeStep({ ...INPUT, round: 2 }, deps);

    assert.ok(!again.ok);
    expect(again.error.code).toBe("E_STORE_CONFLICT");
    expect(llm.calls).toBe(1);
  });

  it("does not mistake a second body of evidence for a replay of the first", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps, outputs, store } = harness(llm);

    assert.ok((await runSynthesizeStep(INPUT, deps)).ok);
    // A round the first draft never saw, with a page the first round did not read.
    writeRound(store, outputs, deps.clock, "retrieve:r2", [passage("c", 5, "a second page, read later")]);

    // Same plan, same round count, same outline: the only difference is what the
    // step would be reading, and that is what makes it a different step.
    const again = await runSynthesizeStep(INPUT, deps);

    assert.ok(!again.ok);
    expect(again.error.code).toBe("E_STORE_CONFLICT");
    expect(again.error.details?.["reason"]).toBe("step_input_changed");
    // Refused before the model was called: the report the log holds is not rewritten.
    expect(llm.calls).toBe(1);
  });

  it("writes a second pass beside the first, named after the round it covers", async () => {
    const llm = llmAnswering([ok({ text: GOOD_REPORT, tokens: TOKENS })]);
    const { deps, outputs, store } = harness(llm);

    assert.ok((await runSynthesizeStep(INPUT, deps)).ok);
    writeRound(store, outputs, deps.clock, "retrieve:r2", [passage("c", 5, "a second page, read later")]);
    const second = await runSynthesizeStep({ ...INPUT, round: 2, pass: 2 }, deps);

    assert.ok(second.ok);
    expect(second.value.stepId).toBe("synthesize-r2");
    expect(second.value.hasReport).toBe(true);
    expect(llm.calls).toBe(2);

    // Both drafts are in the table and both are in the log: a revision is a new
    // step, not an overwrite of the one the gate refused too much of.
    expect(outputs.get(RUN_ID, "synthesize").ok).toBe(true);
    expect(outputs.get(RUN_ID, "synthesize-r2").ok).toBe(true);
    const snapshot = store.getRun(RUN_ID);
    assert.ok(snapshot.ok);
    expect(snapshot.value.steps.filter((step) => step.kind === "synthesize").map((step) => step.id)).toEqual([
      "synthesize",
      "synthesize-r2",
    ]);
  });
});
