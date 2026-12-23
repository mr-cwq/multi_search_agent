import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { parsePlan } from "../src/contracts/plan.js";
import { PLAN_BOUNDS } from "../src/domain/plan.js";
import { ANGLE_TOKENS, QUERY_ANGLES, isAngleToken, rewriteQuestion } from "../src/domain/query.js";

function goodPlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    queries: ["sqlite fts5 ranking", "sqlite fts5 comparison", "sqlite fts5 case study"],
    dimension: "comparison",
    outline: ["What FTS5 ranks", "How ranking compares"],
    ...overrides,
  };
}

describe("the angle vocabulary a plan shares with the rewriter", () => {
  it("is one list, read by both the rewriter's templates and the plan contract", () => {
    assert.deepEqual(ANGLE_TOKENS, [...QUERY_ANGLES.zh, ...QUERY_ANGLES.en]);
    assert.equal(isAngleToken("定义"), true);
    assert.equal(isAngleToken("comparison"), true);
    assert.equal(isAngleToken("vibes"), false);

    // The rewriter builds its expansions out of the same list, which is what
    // "two places must not each write their own" means in practice.
    const rewritten = rewriteQuestion("sqlite");
    assert.equal(rewritten.ok, true);
    if (rewritten.ok) {
      assert.equal(rewritten.value[1], `sqlite ${QUERY_ANGLES.en[0]}`);
    }

    const chinese = rewriteQuestion("sqlite 原理");
    assert.equal(chinese.ok, true);
    if (chinese.ok) {
      assert.equal(chinese.value[1], "sqlite 原理 定义");
    }
  });
});

describe("a plan the model returned", () => {
  it("is accepted when every field is inside the bounds", () => {
    const parsed = parsePlan(goodPlan());

    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.deepEqual(parsed.value.outline, ["What FTS5 ranks", "How ranking compares"]);
    }
  });

  it("refuses a dimension the vocabulary does not carry, and lists the ones it does", () => {
    const parsed = parsePlan(goodPlan({ dimension: "vibes" }));

    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.error.code, "E_LLM_SCHEMA");
      assert.match(parsed.error.message, /vibes/);
      assert.match(parsed.error.message, /定义/);
    }
  });

  it("refuses fewer queries than a plan needs", () => {
    const parsed = parsePlan(goodPlan({ queries: ["one", "two"] }));

    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.error.code, "E_LLM_SCHEMA");
      assert.match(parsed.error.message, /queries/);
    }
  });

  it("refuses more queries than a plan may spend", () => {
    const tooMany = Array.from({ length: PLAN_BOUNDS.maxQueries + 1 }, (_unused, index) => `q${String(index)}`);
    const parsed = parsePlan(goodPlan({ queries: tooMany }));

    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.error.code, "E_LLM_SCHEMA");
    }
  });

  it("refuses the same query twice, because that is the same search paid for twice", () => {
    const parsed = parsePlan(goodPlan({ queries: ["same", "same", "other"] }));

    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.error.code, "E_LLM_SCHEMA");
      assert.match(parsed.error.message, /twice/);
    }
  });

  it("refuses an outline with no shape", () => {
    const one = parsePlan(goodPlan({ outline: ["only one section"] }));
    const six = parsePlan(
      goodPlan({ outline: Array.from({ length: PLAN_BOUNDS.maxSections + 1 }, (_unused, index) => `s${String(index)}`) }),
    );

    assert.equal(one.ok, false);
    assert.equal(six.ok, false);
  });

  it("refuses a blank query instead of searching for whitespace", () => {
    const parsed = parsePlan(goodPlan({ queries: ["a", "b", "   "] }));

    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.error.code, "E_LLM_SCHEMA");
    }
  });

  it("refuses a field nobody asked for, rather than carrying it into the output", () => {
    const parsed = parsePlan(goodPlan({ rationale: "because" }));

    assert.equal(parsed.ok, false);
  });
});
