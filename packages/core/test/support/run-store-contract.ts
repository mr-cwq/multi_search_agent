import assert from "node:assert/strict";

import { describe, it } from "vitest";

import type { AppError, AppErrorCode } from "../../src/domain/errors.js";
import type { Result } from "../../src/domain/result.js";
import type { Run, Step } from "../../src/domain/run.js";
import type { RunEventDraft, RunSnapshot } from "../../src/domain/run-event.js";
import type { RunStatus, StepStatus } from "../../src/domain/status.js";
import type { RunStore } from "../../src/application/run-store.js";

/**
 * The RunStore contract, as data rather than as one adapter's test file. The
 * memory adapter runs it today; the SQLite adapter must run the exact same
 * cases tomorrow, which is what makes the contract the asset and the adapters
 * the replaceable part.
 *
 * Each case asserts against a literal worked out from the ticket, never against
 * a value recomputed the way the store computes it — otherwise both sides could
 * be wrong together and the case would pass for nothing. The companion
 * `run-store.sensitivity.test.ts` proves every case here can fail.
 */

const AT = 1766400000000;

export const RUN: Run = {
  id: "run_01",
  question: "What changed in Node 22's sqlite support?",
  status: "queued",
  createdAt: AT,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

export function runFixture(overrides: Partial<Run> = {}): Run {
  return { ...RUN, ...overrides };
}

export function stepFixture(overrides: Partial<Step> = {}): Step {
  return {
    id: "step_01",
    runId: RUN.id,
    kind: "search",
    inputHash: "sha256:abc",
    status: "pending",
    attempts: 0,
    createdAt: AT,
    ...overrides,
  };
}

export function statusDraft(eventId: string, status: RunStatus, at = AT + 1): RunEventDraft {
  return { eventId, at, payload: { type: "run.status", status } };
}

export function stepCreatedDraft(step: Step, at = AT + 1): RunEventDraft {
  return { eventId: `ev_${step.id}`, at, payload: { type: "step.created", step } };
}

export function stepStatusDraft(
  stepId: string,
  status: StepStatus,
  attempts: number,
  at = AT + 2,
): RunEventDraft {
  return {
    eventId: `ev_${stepId}_${status}_${attempts}`,
    at,
    payload: { type: "step.status", stepId, status, attempts },
  };
}

export function expectOk<T>(result: Result<T, AppError>, what: string): T {
  if (!result.ok) {
    assert.fail(`${what}: expected ok, got ${result.error.code} (${result.error.message})`);
  }

  return result.value;
}

export function expectErr<T>(result: Result<T, AppError>, code: AppErrorCode, what: string): AppError {
  if (result.ok) {
    assert.fail(`${what}: expected ${code}, got ok`);
  }

  assert.equal(result.error.code, code, `${what}: wrong code (${result.error.message})`);

  return result.error;
}

function expectQueuedRun(snapshot: RunSnapshot, what: string): void {
  assert.deepEqual(snapshot.run, RUN, what);
  assert.deepEqual(snapshot.steps, [], `${what}: a fresh run has no steps`);
  assert.equal(snapshot.lastSeq, 1, `${what}: creating a run is the first event`);
}

export interface RunStoreContractCase {
  readonly name: string;
  run(store: RunStore): void | Promise<void>;
}

export const RUN_STORE_CONTRACT_CASES: readonly RunStoreContractCase[] = [
  {
    name: "creates a run as a queued run whose first event is its creation",
    run(store) {
      const created = expectOk(store.createRun(RUN), "createRun");

      expectQueuedRun(created, "created snapshot");

      const events = expectOk(store.listEvents(RUN.id), "listEvents");
      assert.equal(events.length, 1, "only the created event exists");
      assert.equal(events[0]?.seq, 1, "the created event is seq 1");
      assert.equal(events[0]?.payload.type, "run.created", "the first event is the creation");
    },
  },
  {
    name: "reads back exactly the run it stored, and nothing from another run",
    run(store) {
      expectOk(store.createRun(RUN), "createRun run_01");
      expectOk(store.createRun(runFixture({ id: "run_02", question: "second question" })), "createRun run_02");

      expectQueuedRun(expectOk(store.getRun(RUN.id), "getRun run_01"), "run_01");
      const second = expectOk(store.getRun("run_02"), "getRun run_02");
      assert.equal(second.run.question, "second question", "runs do not share state");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents run_01").length, 1, "one event per run");
    },
  },
  {
    name: "reports an unknown run instead of inventing one",
    run(store) {
      expectErr(store.getRun("run_missing"), "E_STORE_NOT_FOUND", "getRun");
      expectErr(store.listEvents("run_missing"), "E_STORE_NOT_FOUND", "listEvents");
      expectErr(
        store.appendEvent("run_missing", statusDraft("ev_1", "running")),
        "E_STORE_NOT_FOUND",
        "appendEvent",
      );
    },
  },
  {
    name: "refuses a second run with the same id",
    run(store) {
      expectOk(store.createRun(RUN), "first createRun");
      expectErr(store.createRun(RUN), "E_STORE_CONFLICT", "duplicate createRun");

      expectQueuedRun(expectOk(store.getRun(RUN.id), "getRun"), "after the refused duplicate");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 1, "no second creation event");
    },
  },
  {
    name: "refuses a run that is not created queued",
    run(store) {
      expectErr(
        store.createRun(runFixture({ status: "running" })),
        "E_INPUT_INVALID_VALUE",
        "createRun(running)",
      );
      expectErr(store.getRun(RUN.id), "E_STORE_NOT_FOUND", "the refused run was not stored");
    },
  },
  {
    name: "numbers appends from the creation event onwards",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      assert.equal(expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "append 1").seq, 2);
      assert.equal(expectOk(store.appendEvent(RUN.id, statusDraft("ev_3", "succeeded")), "append 2").seq, 3);

      const events = expectOk(store.listEvents(RUN.id), "listEvents");
      assert.deepEqual(
        events.map((event) => event.seq),
        [1, 2, 3],
        "the log is dense and ordered",
      );
      assert.deepEqual(
        events.map((event) => event.payload.type),
        ["run.created", "run.status", "run.status"],
        "the log keeps the shape of what happened",
      );
    },
  },
  {
    name: "folds status events into the run it hands back",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "running");

      assert.equal(expectOk(store.getRun(RUN.id), "getRun").run.status, "running", "projection moved on");

      expectOk(store.appendEvent(RUN.id, statusDraft("ev_3", "succeeded")), "succeeded");
      const finished = expectOk(store.getRun(RUN.id), "getRun");

      assert.equal(finished.run.status, "succeeded", "projection follows the last event");
      assert.equal(finished.lastSeq, 3, "the projection knows how far it read");
      assert.equal(finished.run.question, RUN.question, "folding status does not touch the question");
    },
  },
  {
    name: "refuses to resurrect a finished run",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "running");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_3", "succeeded")), "succeeded");

      expectErr(
        store.appendEvent(RUN.id, statusDraft("ev_4", "running")),
        "E_STORE_CONFLICT",
        "succeeded -> running",
      );

      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 3, "the refused write left no trace");
      assert.equal(expectOk(store.getRun(RUN.id), "getRun").run.status, "succeeded", "still finished");
    },
  },
  {
    name: "returns the original event when an idempotency key is replayed",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const draft = stepCreatedDraft(stepFixture());

      const first = expectOk(store.appendEvent(RUN.id, draft), "first append");
      const replay = expectOk(store.appendEvent(RUN.id, draft), "replayed append");

      assert.deepEqual(replay, first, "the replay returns the event already stored");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 2, "the replay did not append");
      assert.equal(expectOk(store.getRun(RUN.id), "getRun").steps.length, 1, "the replay did not add a step");
    },
  },
  {
    name: "refuses a replayed key that carries a different payload",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(stepFixture())), "first append");

      const reused = stepCreatedDraft(stepFixture({ id: "step_02" }));
      expectErr(
        store.appendEvent(RUN.id, { ...reused, eventId: "ev_step_01" }),
        "E_STORE_CONFLICT",
        "same key, other body",
      );

      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 2, "the refused replay appended nothing");
    },
  },
  {
    name: "hands out a frozen log that cannot be rewritten in place",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const events = expectOk(store.listEvents(RUN.id), "listEvents");
      const first = events[0];
      assert.ok(first !== undefined, "the created event exists");

      assert.ok(Object.isFrozen(events), "the array itself is frozen");
      assert.ok(Object.isFrozen(first), "the event is frozen");
      assert.ok(Object.isFrozen(first.payload), "the payload is frozen");
      assert.ok(
        Object.isFrozen((first.payload as { readonly run: Run }).run.constraints),
        "nested values are frozen too, so a caller cannot edit the store through them",
      );

      assert.throws(() => {
        (first as unknown as { seq: number }).seq = 99;
      }, TypeError);

      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents")[0]?.seq, 1, "the store still says 1");
    },
  },
  {
    name: "exposes no way to delete or rewrite an event",
    run(store) {
      const surface = store as unknown as Record<string, unknown>;
      for (const forbidden of ["deleteEvent", "updateEvent", "replaceEvent", "truncate", "clear", "reset"]) {
        assert.equal(typeof surface[forbidden], "undefined", `${forbidden} must not exist on the port`);
      }
    },
  },
  {
    name: "records the step lifecycle in the same log, and folds it",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const step = stepFixture();
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(step)), "step.created");

      assert.deepEqual(expectOk(store.getRun(RUN.id), "getRun").steps, [step], "the step is materialised");

      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 1)), "step running");
      const running = expectOk(store.getRun(RUN.id), "getRun").steps[0];

      assert.equal(running?.status, "running", "the step moved");
      assert.equal(running?.attempts, 1, "the attempt was recorded");
      assert.equal(running?.kind, "search", "the rest of the step is unchanged");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 3, "both step facts are in the run log");
    },
  },
  {
    name: "refuses a step that belongs to another run",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const foreign = stepFixture({ runId: "run_other" });

      expectErr(
        store.appendEvent(RUN.id, stepCreatedDraft(foreign)),
        "E_INPUT_INVALID_VALUE",
        "step of another run",
      );
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 1, "nothing was appended");
      assert.deepEqual(expectOk(store.getRun(RUN.id), "getRun").steps, [], "no step leaked in");
    },
  },
  {
    name: "refuses an illegal step transition",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const step = stepFixture();
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(step)), "step.created");
      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 1)), "running");
      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "succeeded", 1)), "succeeded");

      expectErr(
        store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 2)),
        "E_STORE_CONFLICT",
        "succeeded -> running",
      );
      assert.equal(expectOk(store.getRun(RUN.id), "getRun").steps[0]?.status, "succeeded", "still succeeded");
    },
  },
  {
    name: "commits every write of a successful transaction",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");

      const outcome = expectOk(
        store.transaction(() => {
          expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "append inside");
          expectOk(store.appendEvent(RUN.id, stepCreatedDraft(stepFixture())), "step inside");
          return { ok: true, value: "committed" } as const;
        }),
        "transaction",
      );

      assert.equal(outcome, "committed", "the value travels through");
      assert.equal(expectOk(store.getRun(RUN.id), "getRun").run.status, "running", "the status stuck");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 3, "both writes are in the log");
    },
  },
  {
    name: "rolls back the whole transaction when the work reports an error",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");

      const failure = expectErr(
        store.transaction(() => {
          expectOk(store.createRun(runFixture({ id: "run_02" })), "create inside");
          expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "append inside");
          return { ok: false, error: { code: "E_BUDGET_EXCEEDED" } } as unknown as Result<never, AppError>;
        }),
        "E_BUDGET_EXCEEDED",
        "transaction",
      );
      assert.equal(failure.code, "E_BUDGET_EXCEEDED", "the failure the work chose is the one reported");

      expectErr(store.getRun("run_02"), "E_STORE_NOT_FOUND", "the rolled back run is gone");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 1, "the rolled back append is gone");
      assert.equal(expectOk(store.getRun(RUN.id), "getRun").run.status, "queued", "the run is as it was");
    },
  },
  {
    name: "rolls back when the work throws, and stays usable",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "running");

      expectErr(
        store.transaction(() => {
          expectOk(store.appendEvent(RUN.id, statusDraft("ev_3", "succeeded")), "append inside");
          throw new Error("boom");
        }),
        "E_INTERNAL",
        "a throwing body",
      );

      assert.equal(expectOk(store.getRun(RUN.id), "getRun").run.status, "running", "the throw was rolled back");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_4", "succeeded")), "the store still accepts writes");
    },
  },
  {
    name: "keeps every concurrent append, numbered once",
    async run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const steps = Array.from({ length: 24 }, (_unused, index) =>
        stepFixture({ id: `step_${String(index).padStart(2, "0")}` }),
      );

      await Promise.all(
        steps.map((step) =>
          Promise.resolve().then(() => store.appendEvent(RUN.id, stepCreatedDraft(step))),
        ),
      );

      const events = expectOk(store.listEvents(RUN.id), "listEvents");
      assert.equal(events.length, 25, "no append was lost");
      assert.deepEqual(
        events.map((event) => event.seq),
        Array.from({ length: 25 }, (_unused, index) => index + 1),
        "seq is dense with no duplicates",
      );
      assert.equal(expectOk(store.getRun(RUN.id), "getRun").steps.length, 24, "every step was materialised");
    },
  },
];

/** Wires the suite into a vitest file for one adapter; `factory` must return a fresh store. */
export function describeRunStoreContract(label: string, factory: () => RunStore): void {
  describe(`RunStore contract (${label})`, () => {
    for (const contractCase of RUN_STORE_CONTRACT_CASES) {
      it(contractCase.name, async () => {
        await contractCase.run(factory());
      });
    }
  });
}
