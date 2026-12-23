import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createDeterministicRewriter } from "../src/adapters/rewrite/deterministic.js";
import { planResearch } from "../src/application/plan-research.js";
import { appError } from "../src/domain/errors.js";
import { ANGLE_TOKENS, QUERY_ANGLES } from "../src/domain/query.js";
import { ok, err } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { AppError } from "../src/domain/errors.js";
import type { TokenCounts } from "../src/domain/pricing.js";
import type { LlmCompletion, LlmMessage, LlmPort } from "../src/ports/llm.js";

const QUESTION = "How does SQLite FTS5 rank matches?";

const GOOD_PLAN = {
  queries: ["sqlite fts5 ranking", "sqlite fts5 bm25 comparison", "sqlite fts5 ranking case study"],
  dimension: "comparison",
  outline: ["How FTS5 ranks", "How its ranking compares"],
};

const GOOD_TEXT = JSON.stringify(GOOD_PLAN);

interface Call {
  readonly messages: readonly LlmMessage[];
}

/** A model whose answers are a queue, so a case can say what happened in order. */
function queuedLlm(
  answers: readonly Result<LlmCompletion, AppError>[],
  tokens: TokenCounts = { inputTokens: 30, outputTokens: 40 },
): { llm: LlmPort; calls: Call[] } {
  const calls: Call[] = [];
  let index = 0;

  return {
    calls,
    llm: {
      complete: (request) => {
        calls.push({ messages: request.messages });
        const answer = answers[index];
        index += 1;

        if (answer === undefined) {
          throw new Error(`the test queued ${String(answers.length)} answers and the plan asked for more`);
        }

        return Promise.resolve(answer.ok ? ok({ text: answer.value.text, tokens: answer.value.tokens ?? tokens }) : answer);
      },
    },
  };
}

function answer(text: string): Result<LlmCompletion, AppError> {
  return ok({ text, tokens: { inputTokens: 30, outputTokens: 40 } });
}

async function plan(llm: LlmPort) {
  return planResearch(QUESTION, { llm, rewriter: createDeterministicRewriter() });
}

describe("planning a run", () => {
  it("turns the model's plan into the queries a round will search", async () => {
    const { llm } = queuedLlm([answer(GOOD_TEXT)]);

    const outcome = await plan(llm);

    assert.equal(outcome.ok, true);
    if (!outcome.ok) {
      return;
    }

    assert.equal(outcome.value.source, "plan");
    assert.equal(outcome.value.plan?.dimension, "comparison");
    assert.deepEqual(outcome.value.queries, GOOD_PLAN.queries);
    assert.deepEqual(outcome.value.outline, GOOD_PLAN.outline);
    assert.equal(outcome.value.degrade, null);
    // One turn spent, and it is reported even though nothing went wrong: the
    // ledger is the sum of what was spent, not of what was useful.
    assert.deepEqual(outcome.value.spent, [{ inputTokens: 30, outputTokens: 40 }]);
  });

  it("reads an answer wrapped in a code fence, which is how models answer", async () => {
    const { llm } = queuedLlm([answer("```json\n" + GOOD_TEXT + "\n```")]);

    const outcome = await plan(llm);

    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.value.source, "plan");
      assert.deepEqual(outcome.value.queries, GOOD_PLAN.queries);
    }
  });

  it("asks for the angle vocabulary in the prompt from the one shared list", async () => {
    const { llm, calls } = queuedLlm([answer(GOOD_TEXT)]);

    await plan(llm);

    const system = calls[0]?.messages[0];
    assert.equal(system?.role, "system");
    for (const angle of [...ANGLE_TOKENS, ...QUERY_ANGLES.zh]) {
      assert.match(system?.content ?? "", new RegExp(escapeRegExp(angle)));
    }
    // The bounds are stated, so a model that overshoots was told what the limit was.
    assert.match(system?.content ?? "", /3 to 8/);
    assert.match(system?.content ?? "", /2 to 5/);
  });

  it("retries once with the rejection quoted back, and takes the second answer", async () => {
    const { llm, calls } = queuedLlm([
      answer(JSON.stringify({ ...GOOD_PLAN, dimension: "vibes" })),
      answer(GOOD_TEXT),
    ]);

    const outcome = await plan(llm);

    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.value.source, "plan");
      assert.equal(outcome.value.spent.length, 2, "both turns were paid for");
    }

    const repaired = calls[1]?.messages ?? [];
    assert.equal(repaired.length, 4, "system, question, the rejected answer, the rejection");
    assert.equal(repaired[2]?.role, "assistant");
    assert.match(repaired[2]?.content ?? "", /vibes/);
    assert.equal(repaired[3]?.role, "user");
    assert.match(repaired[3]?.content ?? "", /vibes/);
  });

  it("falls back to the deterministic rewriter after a second bad answer, and says so as an event", async () => {
    const { llm } = queuedLlm([
      answer(JSON.stringify({ ...GOOD_PLAN, queries: ["only one"] })),
      answer("I am afraid I cannot help with that."),
    ]);

    const outcome = await plan(llm);

    assert.equal(outcome.ok, true);
    if (!outcome.ok) {
      return;
    }

    assert.equal(outcome.value.source, "rewriter");
    assert.equal(outcome.value.plan, null);
    assert.equal(outcome.value.queries.length, 8, "the rewriter's own breadth, not the plan's");
    assert.equal(outcome.value.queries[0], "SQLite FTS5 rank matches");
    assert.equal(outcome.value.dimension, null);
    assert.equal(outcome.value.spent.length, 2);

    const degrade = outcome.value.degrade;
    assert.equal(degrade?.type, "run.degraded");
    assert.equal(degrade?.reason, "plan_degraded");
    assert.equal(degrade?.atRound, 0, "planning happens before the first round");
    assert.match(degrade?.detail ?? "", /JSON/);
  });

  it("does not repair a transport failure: that is the scheduler's retry, not a schema problem", async () => {
    const { llm, calls } = queuedLlm([err(appError("E_LLM_TIMEOUT", "the model did not answer"))]);

    const outcome = await plan(llm);

    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.error.code, "E_LLM_TIMEOUT");
    }
    assert.equal(calls.length, 1);
  });
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
