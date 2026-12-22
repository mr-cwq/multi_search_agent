import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createRun } from "../src/application/create-run.js";
import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { inspectRun } from "../src/application/inspect-run.js";
import type { RunStore } from "../src/application/run-store.js";

const AT = 1766400000000;

function rig(): { store: RunStore; now: () => number; newRunId: () => string; idCalls: () => number } {
  const store = createMemoryRunStore();
  let calls = 0;

  return {
    store,
    now: () => AT,
    newRunId: () => {
      calls += 1;

      return "run_from_test";
    },
    idCalls: () => calls,
  };
}

describe("creating a run", () => {
  it("stores a queued run with the question it was given", () => {
    const { store, now, newRunId } = rig();

    const created = createRun(
      { store, now, newRunId },
      { question: "What changed in Node 22's sqlite support?", budgetUsd: 0.3 },
    );

    assert.ok(created.ok, "createRun: expected ok");
    assert.equal(created.value.run.id, "run_from_test");
    assert.equal(created.value.run.question, "What changed in Node 22's sqlite support?");
    assert.equal(created.value.run.status, "queued");
    assert.equal(created.value.run.createdAt, AT);
    assert.equal(created.value.lastSeq, 1, "creating a run is its first event");

    const readBack = store.getRun("run_from_test");
    assert.ok(readBack.ok, "the run is in the store, not only in the return value");
    assert.deepEqual(readBack.value.run, created.value.run);
  });

  it("trims the question, because a trailing space is not information", () => {
    const { store, now, newRunId } = rig();

    const created = createRun({ store, now, newRunId }, { question: "  spaced question \n", budgetUsd: 0.3 });

    assert.ok(created.ok);
    assert.equal(created.value.run.question, "spaced question");
  });

  it("takes the budget it is told and defaults the rounds", () => {
    const { store, now, newRunId } = rig();

    const created = createRun({ store, now, newRunId }, { question: "q", budgetUsd: 1.25 });

    assert.ok(created.ok);
    assert.deepEqual(created.value.run.constraints, { maxRounds: 3, budgetUsd: 1.25 });
  });

  it("refuses a blank question instead of storing a run nobody asked for", () => {
    const { store, now, newRunId } = rig();

    const created = createRun({ store, now, newRunId }, { question: "   \n\t ", budgetUsd: 0.3 });

    assert.ok(!created.ok, "a blank question is not a question");
    assert.equal(created.error.code, "E_INPUT_INVALID_VALUE");
    assert.equal(created.error.details?.["field"], "question");
    assert.ok(!store.getRun("run_from_test").ok, "the refused run was not stored");
  });

  it("refuses limits the schema would reject anyway", () => {
    const { store, now, newRunId } = rig();

    for (const maxRounds of [0, 6, 2.5]) {
      const created = createRun({ store, now, newRunId }, { question: "q", budgetUsd: 0.3, maxRounds });

      assert.ok(!created.ok, `maxRounds ${String(maxRounds)} must be refused`);
      assert.equal(created.error.code, "E_INPUT_INVALID_VALUE");
      assert.equal(created.error.details?.["field"], "maxRounds");
    }

    for (const budgetUsd of [0, -1]) {
      const created = createRun({ store, now, newRunId }, { question: "q", budgetUsd });

      assert.ok(!created.ok, `budgetUsd ${String(budgetUsd)} must be refused`);
      assert.equal(created.error.code, "E_INPUT_INVALID_VALUE");
      assert.equal(created.error.details?.["field"], "budgetUsd");
    }
  });

  it("mints exactly one id per run", () => {
    const { store, now, newRunId, idCalls } = rig();

    createRun({ store, now, newRunId }, { question: "q", budgetUsd: 0.3 });

    assert.equal(idCalls(), 1, "one run, one id");
  });
});

describe("inspecting a run", () => {
  it("returns the run, its steps and its timeline", () => {
    const { store, now, newRunId } = rig();
    const created = createRun({ store, now, newRunId }, { question: "q", budgetUsd: 0.3 });
    assert.ok(created.ok);
    const appended = store.appendEvent("run_from_test", {
      eventId: "ev_running",
      at: AT + 5,
      payload: { type: "run.status", status: "running" },
    });
    assert.ok(appended.ok, "appendEvent: expected ok");

    const view = inspectRun(store, "run_from_test");

    assert.ok(view.ok);
    assert.equal(view.value.run.status, "running");
    assert.equal(view.value.run.createdAt, AT);
    assert.deepEqual(view.value.steps, []);
    assert.deepEqual(
      view.value.events.map((event) => [event.seq, event.payload.type, event.at]),
      [
        [1, "run.created", AT],
        [2, "run.status", AT + 5],
      ],
      "the timeline is the log, in order",
    );
  });

  it("reports an unknown id rather than inventing a run", () => {
    const { store } = rig();

    const view = inspectRun(store, "run_nope");

    assert.ok(!view.ok);
    assert.equal(view.error.code, "E_STORE_NOT_FOUND");
  });
});
