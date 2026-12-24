import assert from "node:assert/strict";

import { describe, it } from "vitest";

import type { AppError, AppErrorCode } from "../src/domain/errors.js";
import type { Result } from "../src/domain/result.js";
import { projectEvent } from "../src/domain/run-event.js";
import type { RunEvent, RunEventPayload, RunMetricsPayload, RunSnapshot, StepReopenCause } from "../src/domain/run-event.js";
import type { Run, Step } from "../src/domain/run.js";

/**
 * What the log means, decided once. These cases go straight at `projectEvent`,
 * the single judge both stores fold through, so a rule asserted here holds for
 * memory and SQLite at the same time.
 *
 * The ticket's sharpest requirement is the one about the end of an attempt: a
 * log that only says "the status changed" cannot answer how much that attempt
 * cost, why it was retried, or why the run degraded.
 */

const AT = 1766400000000;

const RUN: Run = {
  id: "run_01",
  question: "What changed in Node 22's sqlite support?",
  status: "queued",
  createdAt: AT,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

const STEP: Step = {
  id: "step_01",
  runId: RUN.id,
  kind: "synthesize",
  inputHash: "sha256:abc",
  status: "pending",
  attempts: 0,
  createdAt: AT,
};

function event(seq: number, payload: RunEventPayload): RunEvent {
  return { runId: RUN.id, seq, eventId: `ev_${String(seq)}`, at: AT + seq, payload };
}

function eventsOf(payloads: readonly RunEventPayload[]): RunEvent[] {
  return payloads.map((payload, index) => event(index + 1, payload));
}

function expectOk<T>(result: Result<T, AppError>, what: string): T {
  if (!result.ok) {
    assert.fail(`${what}: expected ok, got ${result.error.code} (${result.error.message})`);
  }

  return result.value;
}

function expectErr<T>(result: Result<T, AppError>, code: AppErrorCode, what: string): AppError {
  if (result.ok) {
    assert.fail(`${what}: expected ${code}, got ok`);
  }

  assert.equal(result.error.code, code, `${what}: wrong code (${result.error.message})`);

  return result.error;
}

/** Folds a log from nothing, so every case starts from the same first fact. */
function folded(payloads: readonly RunEventPayload[]): RunSnapshot {
  let snapshot: RunSnapshot | null = null;

  for (const one of eventsOf(payloads)) {
    snapshot = expectOk(projectEvent(snapshot, one), `fold ${one.payload.type}`);
  }

  assert.ok(snapshot !== null, "an empty log projects to nothing");

  return snapshot;
}

const STARTED: readonly RunEventPayload[] = [
  { type: "run.created", run: RUN },
  { type: "step.created", step: STEP },
  { type: "step.status", stepId: STEP.id, status: "running", attempts: 1 },
];

describe("the end of one attempt", () => {
  it("ends a failed attempt with its code, and the step is failed because of it", () => {
    const snapshot = folded([
      ...STARTED,
      {
        type: "step.ended",
        stepId: STEP.id,
        outcome: "failed",
        code: "E_LLM_TIMEOUT",
        attempts: 1,
      },
    ]);

    assert.equal(snapshot.steps[0]?.status, "failed", "the attempt's outcome is the step's standing");
    assert.equal(snapshot.steps[0]?.attempts, 1, "the attempt number survives the end");
    assert.equal(snapshot.lastSeq, 4, "the end is a fact in the log like any other");
  });

  it("ends a succeeded attempt and carries what it cost", () => {
    const ended = {
      type: "step.ended",
      stepId: STEP.id,
      outcome: "succeeded",
      attempts: 1,
      usage: { inputTokens: 1200, outputTokens: 300, microUsd: 3550 },
      pricingVersion: "prices-2026-12",
      outputHash: "sha256:0f1e",
    } as const;

    const snapshot = folded([...STARTED, ended]);

    assert.equal(snapshot.steps[0]?.status, "succeeded");
    assert.equal(
      Object.hasOwn(snapshot.steps[0] ?? {}, "usage"),
      false,
      "usage lives in the event, not as a parallel field the projection could drift from",
    );
    const logged = eventsOf([...STARTED, ended]).at(-1);

    assert.deepEqual(logged?.payload, ended, "the log keeps the usage exactly as it was reported");
  });

  it("refuses a failure that does not say why", () => {
    const failure = projectEvent(
      folded(STARTED),
      event(4, { type: "step.ended", stepId: STEP.id, outcome: "failed", attempts: 1 }),
    );

    expectErr(failure, "E_INPUT_INVALID_VALUE", "a failure with no code");
  });

  it("refuses statistics whose breakdown does not add up to its total", () => {
    // One judgement, one set of numbers: a `byReason` that does not sum to
    // `unsupportedTotal` would give a dashboard and a reader two answers.
    const mismatched = projectEvent(
      folded(STARTED),
      event(4, {
        type: "step.ended",
        stepId: STEP.id,
        outcome: "succeeded",
        attempts: 1,
        stats: {
          claimsTotal: 3,
          unsupportedTotal: 2,
          citationOffered: 4,
          citationResolved: 2,
          citationResolveRatio: 0.5,
          byReason: { no_citation: 1, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 },
        },
      }),
    );

    expectErr(mismatched, "E_INPUT_INVALID_VALUE", "a breakdown that does not add up");
  });

  it("keeps statistics that do add up, next to the outcome they describe", () => {
    const stats = {
      claimsTotal: 3,
      unsupportedTotal: 1,
      citationOffered: 3,
      citationResolved: 2,
      citationResolveRatio: 2 / 3,
      byReason: { no_citation: 0, missing_evidence: 1, offset_mismatch: 0, source_gone: 0 },
    } as const;

    const snapshot = folded([
      ...STARTED,
      { type: "step.ended", stepId: STEP.id, outcome: "succeeded", attempts: 1, stats },
    ]);

    assert.equal(snapshot.steps[0]?.status, "succeeded");
    assert.equal(
      Object.hasOwn(snapshot.steps[0] ?? {}, "stats"),
      false,
      "the numbers live in the event, like the money next to them",
    );
  });

  it("refuses a success that carries a failure code", () => {
    const failure = projectEvent(
      folded(STARTED),
      event(4, {
        type: "step.ended",
        stepId: STEP.id,
        outcome: "succeeded",
        code: "E_LLM_TIMEOUT",
        attempts: 1,
      }),
    );

    expectErr(failure, "E_INPUT_INVALID_VALUE", "a success with a code");
  });

  it("refuses an end that claims an attempt nobody ran", () => {
    const failure = projectEvent(
      folded(STARTED),
      event(4, {
        type: "step.ended",
        stepId: STEP.id,
        outcome: "succeeded",
        attempts: 0,
      }),
    );

    expectErr(failure, "E_INPUT_INVALID_VALUE", "attempts 0");
  });

  it("refuses to end an attempt of a step this run does not have", () => {
    const failure = projectEvent(
      folded(STARTED),
      event(4, { type: "step.ended", stepId: "step_missing", outcome: "succeeded", attempts: 1 }),
    );

    expectErr(failure, "E_STORE_NOT_FOUND", "unknown step");
  });

  it("refuses to end one attempt twice", () => {
    const ended: RunEventPayload = {
      type: "step.ended",
      stepId: STEP.id,
      outcome: "failed",
      code: "E_LLM_TIMEOUT",
      attempts: 1,
    };
    const after = folded([...STARTED, ended]);

    expectErr(
      projectEvent(after, event(5, ended)),
      "E_STORE_CONFLICT",
      "failed -> failed is not a second end",
    );
  });

  it("keeps a step that already succeeded from being re-run", () => {
    const after = folded([
      ...STARTED,
      { type: "step.ended", stepId: STEP.id, outcome: "succeeded", attempts: 1 },
    ]);

    expectErr(
      projectEvent(after, event(5, { type: "step.status", stepId: STEP.id, status: "running", attempts: 2 })),
      "E_STORE_CONFLICT",
      "succeeded -> running",
    );
  });
});

describe("giving up on an attempt so it can be tried again", () => {
  const FAILED_FIRST: readonly RunEventPayload[] = [
    ...STARTED,
    {
      type: "step.ended",
      stepId: STEP.id,
      outcome: "failed",
      code: "E_LLM_RATE_LIMIT",
      attempts: 1,
    },
  ];

  const RETRY: RunEventPayload = {
    type: "step.retried",
    stepId: STEP.id,
    attempt: 2,
    retryClass: "transport",
    delayMs: 500,
    cause: "E_LLM_RATE_LIMIT",
  };

  it("puts a failed step back in line for its next attempt", () => {
    const snapshot = folded([...FAILED_FIRST, RETRY]);

    assert.equal(snapshot.steps[0]?.status, "pending", "waiting again, not failed for good");
    assert.equal(snapshot.steps[0]?.attempts, 2, "the number belongs to the attempt about to run");
    assert.equal(snapshot.lastSeq, 5, "the decision to retry is a fact in the log");
  });

  it("lets the retried attempt run and end, and the second end is the standing one", () => {
    const snapshot = folded([
      ...FAILED_FIRST,
      RETRY,
      { type: "step.status", stepId: STEP.id, status: "running", attempts: 2 },
      { type: "step.ended", stepId: STEP.id, outcome: "succeeded", attempts: 2 },
    ]);

    assert.equal(snapshot.steps[0]?.status, "succeeded");
    assert.equal(snapshot.steps[0]?.attempts, 2, "two attempts happened, and the step says so");
  });

  it("refuses a retry that skips the attempt it is retrying", () => {
    const failure = projectEvent(
      folded(FAILED_FIRST),
      event(5, { ...RETRY, attempt: 3 }),
    );

    expectErr(failure, "E_INPUT_INVALID_VALUE", "attempt 3 after attempt 1");
  });

  it("refuses to retry a step that is not waiting on a failure", () => {
    expectErr(projectEvent(folded(STARTED), event(4, RETRY)), "E_STORE_CONFLICT", "running -> pending");
  });

  it("refuses to retry a step that already succeeded", () => {
    const after = folded([
      ...STARTED,
      { type: "step.ended", stepId: STEP.id, outcome: "succeeded", attempts: 1 },
    ]);

    expectErr(
      projectEvent(after, event(5, { ...RETRY, attempt: 2 })),
      "E_STORE_CONFLICT",
      "succeeded -> pending",
    );
  });

  it("refuses a retry class that no policy would retry", () => {
    const failure = projectEvent(folded(FAILED_FIRST), event(5, {
      ...RETRY,
      retryClass: "policy",
    } as unknown as RunEventPayload));

    expectErr(failure, "E_INPUT_INVALID_VALUE", "a policy failure is not retried");
  });

  it("refuses a negative wait", () => {
    expectErr(
      projectEvent(folded(FAILED_FIRST), event(5, { ...RETRY, delayMs: -1 })),
      "E_INPUT_INVALID_VALUE",
      "negative delay",
    );
  });
});


describe("opening a finished step whose output went missing", () => {
  const SUCCEEDED_IN_RUNNING: readonly RunEventPayload[] = [
    { type: "run.created", run: RUN },
    { type: "run.status", status: "running" },
    { type: "step.created", step: STEP },
    { type: "step.status", stepId: STEP.id, status: "running", attempts: 1 },
    { type: "step.ended", stepId: STEP.id, outcome: "succeeded", attempts: 1 },
  ];

  const REOPEN: RunEventPayload = {
    type: "step.reopened",
    stepId: STEP.id,
    attempt: 2,
    cause: "output_missing",
  };

  it("puts a step that succeeded back in line, on the attempt about to run", () => {
    const snapshot = folded([...SUCCEEDED_IN_RUNNING, REOPEN]);

    assert.equal(snapshot.steps[0]?.status, "pending", "the log has it, the table does not");
    assert.equal(snapshot.steps[0]?.attempts, 2, "a reopen is a new attempt, not a rewritten one");
    assert.equal(snapshot.lastSeq, 6, "the recovery is a fact in the log");
  });

  it("reopens a skipped step the same way, because a skip can carry an artifact too", () => {
    const snapshot = folded([
      { type: "run.created", run: RUN },
      { type: "run.status", status: "running" },
      { type: "step.created", step: STEP },
      { type: "step.status", stepId: STEP.id, status: "skipped", attempts: 1 },
      REOPEN,
    ]);

    assert.equal(snapshot.steps[0]?.status, "pending");
  });

  it("lets the reopened attempt run and end, and the second end is the standing one", () => {
    const snapshot = folded([
      ...SUCCEEDED_IN_RUNNING,
      REOPEN,
      { type: "step.status", stepId: STEP.id, status: "running", attempts: 2 },
      { type: "step.ended", stepId: STEP.id, outcome: "succeeded", attempts: 2 },
    ]);

    assert.equal(snapshot.steps[0]?.status, "succeeded");
    assert.equal(snapshot.steps[0]?.attempts, 2);
  });

  it("refuses to reopen a step this run does not have", () => {
    expectErr(
      projectEvent(folded(SUCCEEDED_IN_RUNNING), event(6, { ...REOPEN, stepId: "plan" })),
      "E_STORE_NOT_FOUND",
      "a step of another run",
    );
  });

  it("refuses to reopen a step that never finished", () => {
    expectErr(
      projectEvent(folded(STARTED), event(4, REOPEN)),
      "E_STORE_CONFLICT",
      "running -> pending",
    );
  });

  it("refuses to reopen a step after the run has stopped", () => {
    const stopped = folded([
      ...SUCCEEDED_IN_RUNNING,
      { type: "run.status", status: "succeeded" },
    ]);

    expectErr(projectEvent(stopped, event(7, REOPEN)), "E_STORE_CONFLICT", "a finished run");
  });

  it("refuses a reopen that skips the attempt it is reopening", () => {
    expectErr(
      projectEvent(folded(SUCCEEDED_IN_RUNNING), event(6, { ...REOPEN, attempt: 3 })),
      "E_INPUT_INVALID_VALUE",
      "attempt 3 after attempt 1",
    );
  });

  it("refuses a reopen whose cause is not one the domain lists", () => {
    expectErr(
      projectEvent(folded(SUCCEEDED_IN_RUNNING), event(6, { ...REOPEN, cause: "lost" as StepReopenCause })),
      "E_INPUT_INVALID_VALUE",
      "only output_missing is a reason",
    );
  });

  it("leaves `step.status` unable to rewind a finished step, reopen or not", () => {
    expectErr(
      projectEvent(folded(SUCCEEDED_IN_RUNNING), event(6, {
        type: "step.status",
        stepId: STEP.id,
        status: "pending",
        attempts: 2,
      })),
      "E_STORE_CONFLICT",
      "succeeded -> pending",
    );
  });
});

describe("what happened to the run while it lived", () => {
  const RUNNING: readonly RunEventPayload[] = [
    { type: "run.created", run: RUN },
    { type: "run.status", status: "running" },
  ];

  it("records a degradation as a fact, without pretending the run ended", () => {
    const degraded = {
      type: "run.degraded",
      reason: "budget_query_halved",
      atRound: 2,
      detail: "only half the planned queries fit in the remaining budget",
    } as const;

    const snapshot = folded([...RUNNING, degraded]);

    assert.equal(snapshot.run.status, "running", "a degrade is not the outcome, the outcome is");
    assert.equal(snapshot.lastSeq, 3, "it is still a fact in the log");
    assert.deepEqual(eventsOf([...RUNNING, degraded]).at(-1)?.payload, degraded, "the reason is kept verbatim");
  });

  it("refuses a degradation reason nobody wrote down", () => {
    const failure = projectEvent(
      folded(REPORTING),
      event(3, {
        type: "run.degraded",
        reason: "felt_slow",
        atRound: 1,
        detail: "",
      } as unknown as RunEventPayload),
    );

    expectErr(failure, "E_INPUT_INVALID_VALUE", "an invented reason");
  });

  it("refuses a degradation on a run that is not running", () => {
    const failure = projectEvent(
      folded([{ type: "run.created", run: RUN }]),
      event(2, { type: "run.degraded", reason: "round_failed", atRound: 1, detail: "first round died" }),
    );

    expectErr(failure, "E_STORE_CONFLICT", "queued -> degraded note");
  });

  it("refuses a degradation in a round the run never reached", () => {
    expectErr(
      projectEvent(
        folded(REPORTING),
        event(3, { type: "run.degraded", reason: "round_failed", atRound: -1, detail: "round -1" }),
      ),
      "E_INPUT_INVALID_VALUE",
      "negative round",
    );
    expectErr(
      projectEvent(
        folded(REPORTING),
        event(3, { type: "run.degraded", reason: "round_failed", atRound: 1.5, detail: "half a round" }),
      ),
      "E_INPUT_INVALID_VALUE",
      "half a round",
    );
  });

  it("records a heartbeat without moving the run", () => {
    const beat = { type: "run.heartbeat", at: AT + 3 } as const;
    const snapshot = folded([...RUNNING, beat]);

    assert.equal(snapshot.run.status, "running", "a heartbeat says the worker lives, nothing else");
    assert.equal(snapshot.lastSeq, 3, "it still takes its place in the log");
  });

  it("refuses a heartbeat whose two clocks disagree", () => {
    const failure = projectEvent(folded(RUNNING), event(3, { type: "run.heartbeat", at: AT + 99 }));

    expectErr(failure, "E_INPUT_INVALID_VALUE", "payload time differs from the event time");
  });

  it("refuses to fold an event it has no rule for, instead of returning nothing", () => {
    const fromTheFuture = {
      type: "run.compacted",
      kept: 3,
    } as unknown as RunEventPayload;

    const refusal = projectEvent(folded(RUNNING), event(3, fromTheFuture));

    expectErr(refusal, "E_INPUT_INVALID_VALUE", "a payload from a newer build");
  });

  it("refuses facts about a run that does not exist", () => {
    expectErr(
      projectEvent(null, event(1, { type: "run.heartbeat", at: AT + 1 })),
      "E_STORE_NOT_FOUND",
      "heartbeat before creation",
    );
    expectErr(
      projectEvent(
        null,
        event(1, { type: "run.degraded", reason: "round_failed", atRound: 1, detail: "" }),
      ),
      "E_STORE_NOT_FOUND",
      "degrade before creation",
    );
  });
});

/**
 * The ledger a run reports about itself: the one place where a number that only
 * the process that ran can know (how long it took) enters the log. Everything
 * else is a count the log can be re-read for, so this event is the exception and
 * has to be worth it — one per run, refused twice.
 */
const LEDGER: RunMetricsPayload = {
  type: "run.metrics",
  counters: [
    { family: "msa_source_hit_total", labels: { outcome: "hit" }, value: 3 },
    { family: "msa_fetch_bytes_total", labels: { kind: "page" }, value: 4096 },
  ],
  histograms: [
    {
      family: "msa_run_duration_seconds",
      labels: {},
      bounds: [1, 5, 30],
      bucketCounts: [0, 1, 2],
      sum: 12.5,
      count: 2,
    },
  ],
};

/** A run that is working: the only state in which a ledger may be reported. */
const REPORTING: readonly RunEventPayload[] = [
  { type: "run.created", run: RUN },
  { type: "run.status", status: "running" },
];

describe("the run's own ledger", () => {
  it("records the ledger as a fact that moves nothing but the cursor", () => {
    const snapshot = folded([...REPORTING, LEDGER]);

    assert.equal(snapshot.run.status, "running", "a ledger is written before the end, not as the end");
    assert.equal(snapshot.metricsReported, true, "the log now carries the run's own numbers");
    assert.equal(snapshot.lastSeq, 3, "it is a fact in the log like any other");
    assert.equal(snapshot.steps.length, 0, "a ledger adds no step");
  });

  it("refuses a second ledger for the same run", () => {
    const twice = projectEvent(folded([...REPORTING, LEDGER]), event(4, LEDGER));

    expectErr(twice, "E_STORE_CONFLICT", "two ledgers");
  });

  it("refuses a family the registry would have refused at registration", () => {
    // Same rule, same code as `#register`: a name outside the namespace, or a
    // counter without `_total`, is a startup mistake that reached the log.
    const noNamespace = projectEvent(
      folded(REPORTING),
      event(3, {
        type: "run.metrics",
        counters: [{ family: "source_hit_total", labels: {}, value: 1 }],
        histograms: [],
      }),
    );
    expectErr(noNamespace, "E_INTERNAL", "a family outside the namespace");

    const noSuffix = projectEvent(
      folded(REPORTING),
      event(3, {
        type: "run.metrics",
        counters: [{ family: "msa_source_hit", labels: {}, value: 1 }],
        histograms: [],
      }),
    );
    expectErr(noSuffix, "E_INTERNAL", "a counter without _total");
  });

  it("refuses bucket counts that do not add up to the count", () => {
    const decreasing = projectEvent(
      folded(REPORTING),
      event(3, {
        type: "run.metrics",
        counters: [],
        histograms: [
          {
            family: "msa_run_duration_seconds",
            labels: {},
            bounds: [1, 5],
            bucketCounts: [2, 1],
            sum: 3,
            count: 2,
          },
        ],
      }),
    );
    expectErr(decreasing, "E_INPUT_INVALID_VALUE", "a bucket that shrinks");

    const shortOfTheCount = projectEvent(
      folded(REPORTING),
      event(3, {
        type: "run.metrics",
        counters: [],
        histograms: [
          {
            family: "msa_run_duration_seconds",
            labels: {},
            bounds: [1, 5],
            bucketCounts: [1, 2],
            sum: 3,
            count: 3,
          },
        ],
      }),
    );
    expectErr(shortOfTheCount, "E_INPUT_INVALID_VALUE", "buckets that do not reach +Inf");
  });

  it("refuses a ledger for a run that is not running", () => {
    // A queued or finished run has no ledger of its own to report: writing one
    // would be a snapshot nobody took.
    expectErr(
      projectEvent(folded([{ type: "run.created", run: RUN }]), event(2, LEDGER)),
      "E_STORE_CONFLICT",
      "queued -> ledger",
    );

    const done = folded([
      ...REPORTING,
      { type: "run.status", status: "succeeded" },
    ]);
    expectErr(projectEvent(done, event(4, LEDGER)), "E_STORE_CONFLICT", "finished -> ledger");
  });
});


