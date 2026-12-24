import assert from "node:assert/strict";

import { describe, it } from "vitest";

import type { AppError, AppErrorCode } from "../../src/domain/errors.js";
import type { Result } from "../../src/domain/result.js";
import type { Run, Step } from "../../src/domain/run.js";
import type { RunEventDraft, RunSnapshot, StepEndedPayload, StepRetriedPayload } from "../../src/domain/run-event.js";
import type { RunStatus, StepStatus } from "../../src/domain/status.js";
import type { RunStore } from "../../src/ports/run-store.js";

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
    kind: "retrieve",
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

/** The end of attempt 1 of `step_01`, succeeded, with a cost worth asserting on. */
export const ENDED_SUCCEEDED_PAYLOAD: StepEndedPayload = {
  type: "step.ended",
  stepId: "step_01",
  outcome: "succeeded",
  attempts: 1,
  usage: { inputTokens: 1200, outputTokens: 300, microUsd: 3550 },
  pricingVersion: "prices-2026-12",
  outputHash: "sha256:0f1e",
};

export const ENDED_SUCCEEDED: RunEventDraft = {
  eventId: "ev_step_01_ended_1",
  at: AT + 3,
  payload: ENDED_SUCCEEDED_PAYLOAD,
};

export const RETRY_DRAFT_PAYLOAD: StepRetriedPayload = {
  type: "step.retried",
  stepId: "step_01",
  attempt: 2,
  retryClass: "transport",
  delayMs: 500,
  cause: "E_LLM_RATE_LIMIT",
};

export const RETRY_DRAFT: RunEventDraft = {
  eventId: "ev_step_01_retry_2",
  at: AT + 4,
  payload: RETRY_DRAFT_PAYLOAD,
};

export const ENDED_FAILED: RunEventDraft = {
  eventId: "ev_step_01_failed_1",
  at: AT + 3,
  payload: {
    type: "step.ended",
    stepId: "step_01",
    outcome: "failed",
    code: "E_LLM_TIMEOUT",
    attempts: 1,
    usage: { inputTokens: 900, outputTokens: 0, microUsd: 2700 },
    pricingVersion: "prices-2026-12",
  },
};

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
      assert.equal(running?.kind, "retrieve", "the rest of the step is unchanged");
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
    name: "ends an attempt with its cost, and folds the end into the step",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const step = stepFixture();
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(step)), "step.created");
      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 1)), "running");
      expectOk(store.appendEvent(RUN.id, ENDED_SUCCEEDED), "step.ended");

      const snapshot = expectOk(store.getRun(RUN.id), "getRun");
      assert.equal(snapshot.steps[0]?.status, "succeeded", "the end is the step's standing");
      assert.equal(snapshot.steps[0]?.attempts, 1, "the attempt number survives the end");
      assert.equal(snapshot.lastSeq, 4, "the end advanced the log like any other fact");

      const events = expectOk(store.listEvents(RUN.id), "listEvents");
      assert.deepEqual(
        events.at(-1)?.payload,
        ENDED_SUCCEEDED_PAYLOAD,
        "the cost and the output hash come back exactly as they went in",
      );
    },
  },
  {
    name: "keeps a failed end's reason, and refuses to end the same attempt twice",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const step = stepFixture();
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(step)), "step.created");
      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 1)), "running");
      expectOk(store.appendEvent(RUN.id, ENDED_FAILED), "step.ended failed");

      const failed = expectOk(store.getRun(RUN.id), "getRun");
      assert.equal(failed.steps[0]?.status, "failed", "a failed attempt leaves the step failed");

      expectErr(
        store.appendEvent(RUN.id, { ...ENDED_FAILED, eventId: "ev_second_end" }),
        "E_STORE_CONFLICT",
        "failed -> failed",
      );
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 4, "the refused end left no trace");
    },
  },
  {
    name: "refuses an end that does not say why it failed, whatever the adapter",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const step = stepFixture();
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(step)), "step.created");
      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 1)), "running");

      expectErr(
        store.appendEvent(RUN.id, {
          eventId: "ev_silent_failure",
          at: AT + 3,
          payload: { type: "step.ended", stepId: step.id, outcome: "failed", attempts: 1 },
        }),
        "E_INPUT_INVALID_VALUE",
        "a failure with no code",
      );

      assert.equal(expectOk(store.getRun(RUN.id), "getRun").steps[0]?.status, "running", "still running");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 3, "nothing was appended");
    },
  },
  {
    name: "treats a replayed end as the same fact, whether or not it spells undefined",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const step = stepFixture();
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(step)), "step.created");
      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 1)), "running");

      const first = expectOk(store.appendEvent(RUN.id, ENDED_SUCCEEDED), "first end");
      const replay = expectOk(store.appendEvent(RUN.id, ENDED_SUCCEEDED), "replayed end");
      assert.deepEqual(replay, first, "the replay returns what is stored");

      // The same body with the absent field written out: JSON drops the key on
      // the way to disk, so "absent" and "undefined" must mean the same draft.
      const spelled = expectOk(
        store.appendEvent(RUN.id, {
          ...ENDED_SUCCEEDED,
          payload: { ...ENDED_SUCCEEDED_PAYLOAD, code: undefined },
        }),
        "replay spelling undefined",
      );
      assert.deepEqual(spelled, first, "an explicitly undefined optional field is not a new fact");

      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 4, "neither replay appended");
      assert.equal(expectOk(store.getRun(RUN.id), "getRun").steps[0]?.status, "succeeded", "one end, one standing");
    },
  },
  {
    name: "gives a failed attempt another try, and the step waits for it",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const step = stepFixture();
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(step)), "step.created");
      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 1)), "running");
      expectOk(store.appendEvent(RUN.id, ENDED_FAILED), "step.ended failed");
      expectOk(store.appendEvent(RUN.id, RETRY_DRAFT), "step.retried");

      const snapshot = expectOk(store.getRun(RUN.id), "getRun");
      assert.equal(snapshot.steps[0]?.status, "pending", "the step is queued for attempt 2");
      assert.equal(snapshot.steps[0]?.attempts, 2, "the attempt number moved on");
      assert.equal(snapshot.lastSeq, 5, "the retry joined the log");

      const events = expectOk(store.listEvents(RUN.id), "listEvents");
      assert.deepEqual(events.at(-1)?.payload, RETRY_DRAFT.payload, "why it retried comes back intact");
    },
  },
  {
    name: "refuses a retry that skips the attempt that failed, whatever the adapter",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      const step = stepFixture();
      expectOk(store.appendEvent(RUN.id, stepCreatedDraft(step)), "step.created");
      expectOk(store.appendEvent(RUN.id, stepStatusDraft(step.id, "running", 1)), "running");
      expectOk(store.appendEvent(RUN.id, ENDED_FAILED), "step.ended failed");

      expectErr(
        store.appendEvent(RUN.id, { ...RETRY_DRAFT, payload: { ...RETRY_DRAFT_PAYLOAD, attempt: 4 } }),
        "E_INPUT_INVALID_VALUE",
        "attempt 4 after attempt 1",
      );
      assert.equal(expectOk(store.getRun(RUN.id), "getRun").steps[0]?.attempts, 1, "the refused retry moved nothing");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 4, "and appended nothing");
    },
  },
  {
    name: "keeps a degradation in the log without ending the run",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "running");
      expectOk(
        store.appendEvent(RUN.id, {
          eventId: "ev_3",
          at: AT + 3,
          payload: {
            type: "run.degraded",
            reason: "budget_query_halved",
            atRound: 2,
            detail: "only half the planned queries fit",
          },
        }),
        "run.degraded",
      );

      const snapshot = expectOk(store.getRun(RUN.id), "getRun");
      assert.equal(snapshot.run.status, "running", "a degrade is not the outcome");
      assert.equal(snapshot.lastSeq, 3, "it is still a fact");

      const events = expectOk(store.listEvents(RUN.id), "listEvents");
      assert.deepEqual(
        events.at(-1)?.payload,
        {
          type: "run.degraded",
          reason: "budget_query_halved",
          atRound: 2,
          detail: "only half the planned queries fit",
        },
        "the reason and the round come back exactly as they went in",
      );
    },
  },
  {
    name: "keeps a heartbeat as a fact about a run that stays where it was",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "running");
      const beat = expectOk(
        store.appendEvent(RUN.id, { eventId: "ev_3", at: AT + 3, payload: { type: "run.heartbeat", at: AT + 3 } }),
        "run.heartbeat",
      );

      const snapshot = expectOk(store.getRun(RUN.id), "getRun");
      assert.equal(snapshot.run.status, "running", "the worker is alive, nothing else is claimed");
      assert.equal(snapshot.lastSeq, 3, "the beat is in the log");
      assert.equal(beat.seq, 3, "and it is the last thing in it");
    },
  },
  {
    name: "refuses a heartbeat whose clocks disagree, whatever the adapter",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "running");

      expectErr(
        store.appendEvent(RUN.id, { eventId: "ev_3", at: AT + 3, payload: { type: "run.heartbeat", at: AT + 9 } }),
        "E_INPUT_INVALID_VALUE",
        "heartbeat logged at one time and claiming another",
      );
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 2, "the refused beat left no trace");
    },
  },
  {
    name: "records one ledger per run, and folds the marker that says it exists",
    run(store) {
      expectOk(store.createRun(RUN), "createRun");
      expectOk(store.appendEvent(RUN.id, statusDraft("ev_2", "running")), "running");

      const ledger = {
        type: "run.metrics",
        counters: [{ family: "msa_source_hit_total", labels: { outcome: "hit" }, value: 2 }],
        histograms: [
          {
            family: "msa_run_duration_seconds",
            labels: {},
            bounds: [1, 5],
            bucketCounts: [1, 1],
            sum: 3,
            count: 1,
          },
        ],
      } as const;

      expectOk(store.appendEvent(RUN.id, { eventId: "ev_3", at: AT + 3, payload: ledger }), "run.metrics");

      const snapshot = expectOk(store.getRun(RUN.id), "getRun");
      assert.equal(snapshot.metricsReported, true, "the projection knows the ledger exists");
      assert.equal(snapshot.run.status, "running", "a ledger is not the end of the run");
      assert.equal(snapshot.lastSeq, 3, "it is in the log");

      // A second ledger is refused by the fold the readers share, and the fixed
      // event id means a replay is the same fact rather than a second one.
      expectErr(
        store.appendEvent(RUN.id, { eventId: "ev_4", at: AT + 4, payload: ledger }),
        "E_STORE_CONFLICT",
        "two ledgers",
      );
      const replayed = expectOk(
        store.appendEvent(RUN.id, { eventId: "ev_3", at: AT + 3, payload: ledger }),
        "replay",
      );
      assert.equal(replayed.seq, 3, "the replay is the event already stored");
      assert.equal(expectOk(store.listEvents(RUN.id), "listEvents").length, 3, "no second ledger was appended");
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
  {
    name: "lists the newest runs first, at most as many as were asked for",
    run(store) {
      expectOk(store.createRun(runFixture({ id: "run_old", createdAt: AT })), "createRun run_old");
      expectOk(store.createRun(runFixture({ id: "run_new", createdAt: AT + 2000 })), "createRun run_new");
      expectOk(store.createRun(runFixture({ id: "run_mid", createdAt: AT + 1000 })), "createRun run_mid");

      const two = expectOk(store.listRuns(2), "listRuns(2)");

      assert.deepEqual(
        two.map((snapshot) => snapshot.run.id),
        ["run_new", "run_mid"],
        "newest first, and only as many as asked",
      );
      assert.equal(two[0]?.run.question, RUN.question, "the snapshot is the whole run, not just its id");
      assert.equal(two[0]?.lastSeq, 1, "a listed run carries its log position");

      assert.deepEqual(
        expectOk(store.listRuns(10), "listRuns(10)").map((snapshot) => snapshot.run.id),
        ["run_new", "run_mid", "run_old"],
        "a count, not a window: asking for more than there are returns what there is",
      );

      assert.ok(Object.isFrozen(two[0]), "what a list hands out is frozen like everything else");

      expectErr(store.listRuns(0), "E_INPUT_INVALID_VALUE", "listRuns(0)");
      expectErr(store.listRuns(1.5), "E_INPUT_INVALID_VALUE", "listRuns(1.5)");
    },
  },
  {
    name: "lists nothing when there are no runs, rather than failing",
    run(store) {
      assert.deepEqual(expectOk(store.listRuns(5), "listRuns(5)"), [], "an empty store lists nothing");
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



