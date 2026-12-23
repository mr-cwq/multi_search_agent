import { describe, expect, it } from "vitest";

import { RUN_TRANSITIONS, STEP_TRANSITIONS, canTransition } from "../src/index.js";

describe("run status machine", () => {
  it("allows the documented forward edges", () => {
    expect(canTransition("run", "queued", "running")).toBe(true);
    expect(canTransition("run", "running", "succeeded")).toBe(true);
    expect(canTransition("run", "running", "degraded")).toBe(true);
    expect(canTransition("run", "running", "failed")).toBe(true);
    expect(canTransition("run", "running", "cancelled")).toBe(true);
  });

  it("refuses to resurrect or rewind a run", () => {
    expect(canTransition("run", "succeeded", "running")).toBe(false);
    expect(canTransition("run", "failed", "running")).toBe(false);
    expect(canTransition("run", "cancelled", "queued")).toBe(false);
    expect(canTransition("run", "queued", "succeeded")).toBe(false);
  });

  it("declares an edge list for every status, including the terminal ones", () => {
    for (const status of Object.keys(RUN_TRANSITIONS)) {
      expect(Array.isArray(RUN_TRANSITIONS[status as keyof typeof RUN_TRANSITIONS])).toBe(true);
    }
    expect(RUN_TRANSITIONS.succeeded).toEqual([]);
    expect(RUN_TRANSITIONS.failed).toEqual([]);
    expect(RUN_TRANSITIONS.cancelled).toEqual([]);
  });
});

describe("step status machine", () => {
  it("allows running and skipping from pending", () => {
    expect(canTransition("step", "pending", "running")).toBe(true);
    expect(canTransition("step", "pending", "skipped")).toBe(true);
  });

  it("refuses any edge out of a finished step", () => {
    expect(canTransition("step", "succeeded", "running")).toBe(false);
    expect(canTransition("step", "skipped", "running")).toBe(false);
    expect(STEP_TRANSITIONS.succeeded).toEqual([]);
    expect(STEP_TRANSITIONS.skipped).toEqual([]);
  });

  it("allows a round that ran and found nothing to end as skipped", () => {
    // A round only learns it produced nothing by running, so `skipped` is reachable
    // from `running` as well as from the pending step a budget declined to start.
    expect(canTransition("step", "running", "skipped")).toBe(true);
    expect(canTransition("step", "running", "succeeded")).toBe(true);
    expect(canTransition("step", "running", "failed")).toBe(true);
  });

  it("lets a failed attempt wait for another one, and nothing else rewind", () => {
    // The single exception, and the reason `failed` is not a terminal step
    // status: what ended is the attempt, not the step (ADR-0007).
    expect(STEP_TRANSITIONS.failed).toEqual(["pending"]);
    expect(canTransition("step", "failed", "pending")).toBe(true);
    expect(canTransition("step", "failed", "succeeded")).toBe(false);
    expect(canTransition("step", "failed", "running")).toBe(false);
    expect(canTransition("step", "succeeded", "pending")).toBe(false);
    expect(canTransition("step", "pending", "pending")).toBe(false);
  });
});

