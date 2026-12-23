import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createMemoryStepOutputStore } from "../src/adapters/memory/step-output-store.js";
import { createDeterministicRewriter } from "../src/adapters/rewrite/deterministic.js";
import { runPlanStep } from "../src/application/plan-step.js";
import type { PlanStepDeps } from "../src/application/plan-step.js";
import { appError } from "../src/domain/errors.js";
import { pricingOf } from "../src/domain/pricing.js";
import { err, ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { Run } from "../src/domain/run.js";
import type { LlmCompletion, LlmPort } from "../src/ports/llm.js";
import type { AppError } from "../src/domain/errors.js";
import { createFakeClock } from "./support/fake-clock.js";

/**
 * The plan step, exercised as the Step the log has to be able to honour: events in
 * order, an artifact before the hash that cites it, a short circuit that spends
 * nothing, and the rewriter's stand-in recorded as a degrade rather than hidden.
 */

const RUN_ID = "run_plan";
const QUESTION = "how does fts5 rank";

const MODEL = "gpt-4o-mini";
const TOKENS = { inputTokens: 1_200, outputTokens: 180 };

function hash(text: string): string {
  return `h(${text})`;
}

function llmAnswering(answers: readonly Result<LlmCompletion, AppError>[]): LlmPort & { calls: number } {
  const scripted = {
    calls: 0,
    complete: (): Promise<Result<LlmCompletion, AppError>> => {
      const answer = answers[Math.min(scripted.calls, answers.length - 1)];
      scripted.calls += 1;

      return Promise.resolve(answer ?? err(appError("E_INTERNAL", "the script ran out")));
    },
  };

  return scripted;
}

const GOOD_PLAN = JSON.stringify({
  queries: ["fts5 bm25", "fts5 ranking function", "sqlite fts5 phrase query"],
  // One of `QUERY_ANGLES`: the plan's angle is drawn from a fixed vocabulary.
  dimension: "how it works",
  outline: ["What fts5 is", "How bm25 ranks"],
});

function setup(llm: LlmPort, overrides: Partial<PlanStepDeps> = {}): {
  deps: PlanStepDeps;
  store: ReturnType<typeof createMemoryRunStore>;
  outputs: ReturnType<typeof createMemoryStepOutputStore>;
} {
  const store = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();
  // A run is created queued; the plan step reads the run, it does not start it.
  const run: Run = {
    id: RUN_ID,
    question: QUESTION,
    status: "queued",
    createdAt: 0,
    constraints: { maxRounds: 1, budgetUsd: 0.3 },
  };
  assert.ok(store.createRun(run).ok);

  const pricing = pricingOf();
  assert.ok(pricing.ok);

  return {
    store,
    outputs,
    deps: {
      runs: store,
      outputs,
      research: { llm, rewriter: createDeterministicRewriter() },
      clock: createFakeClock(),
      hash,
      pricing: { table: pricing.value, model: MODEL },
      ...overrides,
    },
  };
}

function eventIds(store: ReturnType<typeof createMemoryRunStore>): string[] {
  const events = store.listEvents(RUN_ID);
  assert.ok(events.ok);

  return events.value.map((event) => event.eventId);
}

describe("the plan step", () => {
  it("writes created, running and ended in order, and stores the plan under its hash", async () => {
    const llm = llmAnswering([ok({ text: GOOD_PLAN, tokens: TOKENS })]);
    const { deps, store, outputs } = setup(llm);

    const result = await runPlanStep({ runId: RUN_ID, question: QUESTION }, deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("succeeded");
    expect(result.value.source).toBe("plan");
    expect(result.value.degrade).toBeNull();
    expect(result.value.queries).toHaveLength(3);
    expect(result.value.outline).toEqual(["What fts5 is", "How bm25 ranks"]);
    expect(result.value.outputHash).not.toBeNull();

    expect(eventIds(store)).toEqual([
      `${RUN_ID}:run.created`,
      `${RUN_ID}:plan:created`,
      `${RUN_ID}:plan:running:1`,
      `${RUN_ID}:plan:ended:1`,
    ]);

    const stored = outputs.get(RUN_ID, "plan");
    assert.ok(stored.ok);
    expect(stored.value.outputHash).toBe(result.value.outputHash);
    expect(stored.value.payload).toMatchObject({ source: "plan", queries: result.value.queries });
  });

  it("charges the attempt at the price list it names", async () => {
    const llm = llmAnswering([ok({ text: GOOD_PLAN, tokens: TOKENS })]);
    const { deps, store } = setup(llm);

    await runPlanStep({ runId: RUN_ID, question: QUESTION }, deps);

    const events = store.listEvents(RUN_ID);
    assert.ok(events.ok);
    const ended = events.value.at(-1);
    assert.ok(ended !== undefined && ended.payload.type === "step.ended");

    // 1_200 × 150/1k + 180 × 600/1k = 180 + 108 micro dollars, at the base list.
    expect(ended.payload.usage).toEqual({ inputTokens: 1_200, outputTokens: 180, microUsd: 288 });
    expect(ended.payload.pricingVersion).toBe("2026-12-01");
  });

  it("lets the rewriter stand in and reports it as a degrade, not a failure", async () => {
    // Two turns: the first answer is unusable and the repair turn answers the same.
    const unusable = ok({ text: "I would rather not", tokens: TOKENS });
    const llm = llmAnswering([unusable, unusable]);
    const { deps } = setup(llm);

    const result = await runPlanStep({ runId: RUN_ID, question: QUESTION }, deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("succeeded");
    expect(result.value.source).toBe("rewriter");
    expect(result.value.queries.length).toBeGreaterThanOrEqual(3);
    expect(result.value.outline).toEqual([]);
    expect(result.value.degrade?.reason).toBe("plan_degraded");
    expect(result.value.outputHash).not.toBeNull();
    expect(llm.calls).toBe(2);
  });

  it("ends failed on a transport error, and leaves the step retryable", async () => {
    const llm = llmAnswering([err(appError("E_LLM_TIMEOUT", "the provider did not answer"))]);
    const { deps, store } = setup(llm);

    const result = await runPlanStep({ runId: RUN_ID, question: QUESTION }, deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.code).toBe("E_LLM_TIMEOUT");
    expect(result.value.outputHash).toBeNull();
    expect(result.value.degrade).toBeNull();
    // A transport failure is the scheduler's to retry: the step records one attempt.
    expect(llm.calls).toBe(1);

    const snapshot = store.getRun(RUN_ID);
    assert.ok(snapshot.ok);
    expect(snapshot.value.steps[0]?.status).toBe("failed");
  });

  it("short-circuits a finished plan instead of spending the turns again", async () => {
    const llm = llmAnswering([ok({ text: GOOD_PLAN, tokens: TOKENS })]);
    const { deps, store } = setup(llm);

    const first = await runPlanStep({ runId: RUN_ID, question: QUESTION }, deps);
    assert.ok(first.ok);
    const before = eventIds(store);

    const again = await runPlanStep({ runId: RUN_ID, question: QUESTION }, deps);

    assert.ok(again.ok);
    expect(again.value.outputHash).toBe(first.value.outputHash);
    expect(again.value.queries).toEqual(first.value.queries);
    // Neither a new event nor a second call: the plan is already a fact.
    expect(eventIds(store)).toEqual(before);
    expect(llm.calls).toBe(1);
  });

  it("refuses to plan a different question into the same step", async () => {
    const llm = llmAnswering([ok({ text: GOOD_PLAN, tokens: TOKENS })]);
    const { deps } = setup(llm);

    assert.ok((await runPlanStep({ runId: RUN_ID, question: QUESTION }, deps)).ok);

    const other = await runPlanStep({ runId: RUN_ID, question: "a different question" }, deps);

    assert.ok(!other.ok);
    expect(other.error.code).toBe("E_STORE_CONFLICT");
    expect(other.error.details).toMatchObject({ reason: "step_input_changed" });
  });

  it("closes the attempt when the model has no price, rather than leaving it running", async () => {
    const llm = llmAnswering([ok({ text: GOOD_PLAN, tokens: TOKENS })]);
    const pricing = pricingOf();
    assert.ok(pricing.ok);
    const { deps, store } = setup(llm, { pricing: { table: pricing.value, model: "gpt-5-imaginary" } });

    const result = await runPlanStep({ runId: RUN_ID, question: QUESTION }, deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.code).toBe("E_INPUT_INVALID_VALUE");

    const snapshot = store.getRun(RUN_ID);
    assert.ok(snapshot.ok);
    expect(snapshot.value.steps[0]?.status).toBe("failed");
  });

  it("hands the model call the run's signal, so a cancel reaches the provider", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const llm: LlmPort = {
      complete: (request) => {
        seen = request.signal;
        // What an aborted fetch looks like from the port's side.
        controller.abort();

        return Promise.resolve(err(appError("E_CANCELLED", "the model call was cancelled")));
      },
    };
    const { deps, store } = setup(llm);

    const result = await runPlanStep({ runId: RUN_ID, question: QUESTION, signal: controller.signal }, deps);

    assert.ok(seen !== undefined, "the port was given no signal at all");
    expect(seen.aborted).toBe(true);
    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.code).toBe("E_CANCELLED");

    const snapshot = store.getRun(RUN_ID);
    assert.ok(snapshot.ok);
    expect(snapshot.value.steps[0]?.status).toBe("failed");
  });
});
