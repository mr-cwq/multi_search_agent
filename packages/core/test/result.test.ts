import { describe, expect, it } from "vitest";

import { appError, err, isAppError, isOk, map, ok, unwrapOr } from "../src/index.js";

describe("Result", () => {
  it("carries either a value or an error, never both", () => {
    const success = ok(41);
    const failure = err(appError("E_INTERNAL", "boom"));

    expect(isOk(success)).toBe(true);
    expect(isOk(failure)).toBe(false);
    expect(unwrapOr(success, 0)).toBe(41);
    expect(unwrapOr(failure, 0)).toBe(0);
  });

  it("maps only the success branch", () => {
    const incremented = map(ok(41), (value) => value + 1);
    const untouched = map(err(appError("E_INTERNAL", "boom")), (value: number) => value + 1);

    expect(unwrapOr(incremented, 0)).toBe(42);
    expect(isOk(untouched)).toBe(false);
  });
});

describe("AppError", () => {
  it("is a real Error so boundaries can throw it, and is recognised as one", () => {
    const failure = appError("E_BUDGET_EXCEEDED", "budget exhausted");

    expect(failure).toBeInstanceOf(Error);
    expect(failure.name).toBe("AppError");
    expect(failure.code).toBe("E_BUDGET_EXCEEDED");
    expect(isAppError(failure)).toBe(true);
    expect(isAppError(new Error("plain"))).toBe(false);
    expect(isAppError({ code: "E_INTERNAL", message: "looks similar" })).toBe(false);
  });

  it("keeps structured details for the caller", () => {
    const failure = appError("E_INPUT_INVALID", "bad config", { key: "DB_PATH" });

    expect(failure.details).toEqual({ key: "DB_PATH" });
  });
});
