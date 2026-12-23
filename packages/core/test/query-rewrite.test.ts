import { describe, expect, it } from "vitest";

import {
  REWRITE_BOUNDS,
  canonicalSubject,
  rewriteQuestion,
} from "../src/domain/query.js";
import { createDeterministicRewriter } from "../src/adapters/rewrite/deterministic.js";
import type { AppError } from "../src/domain/errors.js";
import type { Result } from "../src/domain/result.js";

/**
 * The rewrite as a contract, not as a snapshot of one string.
 *
 * The properties a run depends on: the same question rewrites to the same bytes
 * (a re-run must not pay for different searches), there are always between five
 * and eight queries, and none repeats. The exact wording of a dimension is a
 * product decision and is pinned only for the two forms the ticket names.
 */

function queries(result: Result<readonly string[], AppError>): readonly string[] {
  if (!result.ok) {
    throw new Error(`expected queries, got ${result.error.code}: ${result.error.message}`);
  }

  return result.value;
}

const ZH_QUESTION = "请问如何评估 Node.js 22 内置 SQLite 在生产环境的可用性？";
const EN_QUESTION = "What changed in Node 22's sqlite support?";

describe("query rewriting", () => {
  it("rewrites the same question to byte-identical queries every time", () => {
    const first = JSON.stringify(queries(rewriteQuestion(ZH_QUESTION)));
    const second = JSON.stringify(queries(rewriteQuestion(ZH_QUESTION)));

    expect(second).toBe(first);
    expect(JSON.stringify(queries(createDeterministicRewriter().rewrite(ZH_QUESTION)))).toBe(first);
  });

  it("returns between five and eight queries, deduplicated, for a question in either language", () => {
    for (const question of [ZH_QUESTION, EN_QUESTION]) {
      const result = queries(rewriteQuestion(question));

      expect(result.length).toBeGreaterThanOrEqual(REWRITE_BOUNDS.min);
      expect(result.length).toBeLessThanOrEqual(REWRITE_BOUNDS.max);
      expect(new Set(result).size).toBe(result.length);
      expect(result.every((query) => query.trim() === query && query !== "")).toBe(true);
    }
  });

  it("leads with the subject once the question's shell is peeled off", () => {
    expect(queries(rewriteQuestion(ZH_QUESTION))[0]).toBe("评估 Node.js 22 内置 SQLite 在生产环境的可用性");
    expect(queries(rewriteQuestion(EN_QUESTION))[0]).toBe("changed in Node 22's sqlite support");
  });

  it("expands in the language the subject was written in", () => {
    const zh = queries(rewriteQuestion(ZH_QUESTION));
    const en = queries(rewriteQuestion(EN_QUESTION));

    expect(zh.some((query) => query.endsWith(" 原理"))).toBe(true);
    expect(en.some((query) => query.endsWith(" how it works"))).toBe(true);
  });

  it("peels trailing punctuation and question particles", () => {
    expect(canonicalSubject("Node 22 的 sqlite 稳定吗？")).toBe("Node 22 的 sqlite 稳定");
    expect(canonicalSubject("  What   is  better-sqlite3?  ")).toBe("better-sqlite3");
  });

  it("refuses a question that is nothing but shell", () => {
    const result = rewriteQuestion("请问？");

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.error.code).toBe("E_INPUT_INVALID_VALUE");
      expect(result.error.details?.["reason"]).toBe("empty_question");
    }
  });

  it("keeps the count inside the bounds whatever it is asked for", () => {
    expect(queries(rewriteQuestion(EN_QUESTION, { maxQueries: 1 })).length).toBe(REWRITE_BOUNDS.min);
    expect(queries(rewriteQuestion(EN_QUESTION, { maxQueries: 99 })).length).toBe(REWRITE_BOUNDS.max);
    expect(queries(rewriteQuestion(EN_QUESTION, { maxQueries: Number.NaN })).length).toBe(
      REWRITE_BOUNDS.max,
    );
  });
});
