import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  APP_ERROR_CODES,
  ERROR_REGISTRY,
  categoryOf,
  exitCodeFor,
  httpStatusFor,
  isRetryable,
} from "../src/index.js";

const snapshot = JSON.parse(
  readFileSync(new URL("./errors.snapshot.json", import.meta.url), "utf8"),
) as unknown;

describe("error registry", () => {
  it("matches the locked snapshot", () => {
    // A new or re-worded code has to show up here as a diff, not slide in.
    expect(ERROR_REGISTRY).toEqual(snapshot);
  });

  it("gives every code all four facets", () => {
    expect(APP_ERROR_CODES.length).toBeGreaterThan(0);
    for (const code of APP_ERROR_CODES) {
      const facet = ERROR_REGISTRY[code];
      expect(facet, code).toBeDefined();
      expect(typeof facet.category, code).toBe("string");
      expect(typeof facet.retryable, code).toBe("boolean");
      expect(Number.isInteger(facet.httpStatus), code).toBe(true);
      expect(Number.isInteger(facet.exitCode), code).toBe(true);
    }
  });

  it("keeps the published numbers readable through the accessors", () => {
    expect(httpStatusFor("E_BUDGET_EXCEEDED")).toBe(402);
    expect(exitCodeFor("E_CANCELLED")).toBe(4);
    expect(categoryOf("E_FETCH_BLOCKED")).toBe("policy");
    expect(isRetryable("E_LLM_TIMEOUT")).toBe(true);
    expect(isRetryable("E_INPUT_INVALID")).toBe(false);
  });

  it("tells an unknown option apart from a bad value, both under the input family", () => {
    expect(exitCodeFor("E_INPUT_INVALID_OPTION")).toBe(2);
    expect(exitCodeFor("E_INPUT_INVALID_VALUE")).toBe(2);
    expect("E_INPUT_INVALID_OPTION").not.toBe("E_INPUT_INVALID_VALUE");
    // Every input failure keeps the stable family prefix scripts can match on.
    for (const code of APP_ERROR_CODES) {
      if (categoryOf(code) === "input") {
        expect(code.startsWith("E_INPUT_INVALID"), code).toBe(true);
      }
    }
  });

  it("tells a missing report apart from a missing run, and calls neither a 500", () => {
    // The two are related and not the same: a run that exists may have published
    // nothing yet, and a reader that could not tell those apart would send its
    // caller looking for a run that was never created.
    expect(categoryOf("E_REPORT_NOT_FOUND")).toBe("notfound");
    expect(httpStatusFor("E_REPORT_NOT_FOUND")).toBe(404);
    expect(isRetryable("E_REPORT_NOT_FOUND")).toBe(false);
    // Reading is not failing: "nothing published yet" is not the run's verdict (1),
    // and it is not a bad argument either (2, which is what an unknown id gets).
    expect(exitCodeFor("E_REPORT_NOT_FOUND")).toBe(1);
    expect(exitCodeFor("E_STORE_NOT_FOUND")).toBe(2);
  });

  it("reserves 500 for internal faults, so the catch-all cannot swallow a real cause", () => {
    expect(APP_ERROR_CODES.filter((code) => code === "E_INTERNAL")).toHaveLength(1);
    for (const code of APP_ERROR_CODES) {
      if (categoryOf(code) === "internal") {
        expect(httpStatusFor(code), code).toBe(500);
      } else {
        expect(httpStatusFor(code), code).not.toBe(500);
      }
    }
  });
});
