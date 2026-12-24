import { describe, expect, it } from "vitest";

import {
  MAX_STEP_OUTPUT_BYTES,
  STEP_OUTPUT_SCHEMA_VERSION,
  acceptOutput,
  currentPayload,
} from "../src/domain/step-output.js";
import type { StepOutput, StepOutputDraft } from "../src/domain/step-output.js";

const hash = (text: string): string => `sha256:${String(text.length)}:${text}`;

function draft(overrides: Partial<StepOutputDraft> = {}): StepOutputDraft {
  return {
    runId: "run_01",
    stepId: "step_01",
    kind: "plan",
    inputHash: "sha256:abc",
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: { queries: [{ q: "node 22 sqlite", dimension: "release" }] },
    createdAt: 1766400000000,
    ...overrides,
  };
}

function accepted(overrides: Partial<StepOutputDraft> = {}): StepOutput {
  const outcome = acceptOutput(draft(overrides), hash);

  if (!outcome.ok) {
    throw new Error(`expected an accepted output, got ${outcome.error.code}`);
  }

  return outcome.value;
}

describe("a step output's digest", () => {
  it("is the same for the same content, even when the payload's keys arrived in another order", () => {
    const one = accepted({ payload: { a: 1, b: 2 } });
    const other = accepted({ payload: { b: 2, a: 1 } });

    expect(one.outputHash).toBe(other.outputHash);
  });

  it("changes when any part of the content changes", () => {
    const base = accepted().outputHash;

    expect(accepted({ payload: { queries: [] } }).outputHash).not.toBe(base);
    expect(accepted({ kind: "synthesize" }).outputHash).not.toBe(base);
    expect(accepted({ inputHash: "sha256:def" }).outputHash).not.toBe(base);
    expect(accepted({ schemaVersion: STEP_OUTPUT_SCHEMA_VERSION + 1 }).outputHash).not.toBe(base);
  });

  it("does not depend on where the output is stored or when it was written", () => {
    const base = accepted().outputHash;

    expect(accepted({ runId: "run_02" }).outputHash).toBe(base);
    expect(accepted({ stepId: "step_02" }).outputHash).toBe(base);
    expect(accepted({ createdAt: 1 }).outputHash).toBe(base);
  });
});

describe("what an output may not be", () => {
  it("refuses a payload over the cap, and says both the cap and what it measured", () => {
    // A JSON string of `n` plain characters occupies `n + 2` bytes: the quotes.
    const outcome = acceptOutput(draft({ payload: "a".repeat(MAX_STEP_OUTPUT_BYTES - 1) }), hash);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_INPUT_INVALID_VALUE");
      expect(outcome.error.message).toContain(String(MAX_STEP_OUTPUT_BYTES));
      expect(outcome.error.message).toContain(String(MAX_STEP_OUTPUT_BYTES + 1));
      expect(outcome.error.details?.["bytes"]).toBe(String(MAX_STEP_OUTPUT_BYTES + 1));
      expect(outcome.error.details?.["cap"]).toBe(String(MAX_STEP_OUTPUT_BYTES));
    }
  });

  it("accepts a payload of exactly the cap", () => {
    const outcome = acceptOutput(draft({ payload: "a".repeat(MAX_STEP_OUTPUT_BYTES - 2) }), hash);

    expect(outcome.ok).toBe(true);
  });

  it("measures the cap in bytes, not characters", () => {
    // Each of these is three bytes in UTF-8, so a third of the characters still
    // fills it; measured in characters this payload would pass.
    const outcome = acceptOutput(draft({ payload: "中".repeat(MAX_STEP_OUTPUT_BYTES / 3 + 1) }), hash);

    expect(outcome.ok).toBe(false);
  });

  it("refuses a payload JSON cannot carry", () => {
    const outcome = acceptOutput(draft({ payload: { at: undefined } }), hash);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_INPUT_INVALID_VALUE");
    }
  });

  it("refuses an unnamed step, an unknown kind and a nonsense version", () => {
    for (const broken of [
      { stepId: "" },
      { runId: "" },
      { kind: "grade" as StepOutputDraft["kind"] },
      { inputHash: "" },
      { schemaVersion: 0 },
      { schemaVersion: 1.5 },
      { createdAt: -1 },
    ]) {
      const outcome = acceptOutput(draft(broken), hash);

      expect(outcome.ok, JSON.stringify(broken)).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe("E_INPUT_INVALID_VALUE");
        expect(outcome.error.message).toContain(Object.keys(broken)[0] ?? "");
      }
    }
  });
});

describe("reading a payload back", () => {
  it("hands out the payload of the version this build writes", () => {
    const output = accepted();
    const payload = currentPayload(output);

    expect(payload.ok).toBe(true);
    if (payload.ok) {
      expect(payload.value).toEqual(output.payload);
    }
  });

  it("refuses a newer version instead of reading it as this one", () => {
    const outcome = currentPayload(accepted({ schemaVersion: STEP_OUTPUT_SCHEMA_VERSION + 1 }));

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_STORE_SCHEMA_TOO_NEW");
      expect(outcome.error.details?.["schemaVersion"]).toBe(String(STEP_OUTPUT_SCHEMA_VERSION + 1));
      expect(outcome.error.details?.["knownVersion"]).toBe(String(STEP_OUTPUT_SCHEMA_VERSION));
    }
  });

  it("refuses a version-1 row by name rather than reading prose as claims", () => {
    // The bump to 2 is a shape change, not a widening: a v1 synthesize payload is
    // sections of prose with no claims in it, and a build that guessed would be
    // gating a report nobody wrote (ADR-0021).
    const outcome = currentPayload(accepted({ schemaVersion: 1, kind: "synthesize" }));

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_STORE_SCHEMA_TOO_NEW");
      expect(outcome.error.details?.["schemaVersion"]).toBe("1");
      expect(outcome.error.details?.["knownVersion"]).toBe("2");
    }
  });
});
