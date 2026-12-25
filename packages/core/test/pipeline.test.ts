import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createLogger } from "../src/adapters/logging/logger.js";
import { createRunLedger } from "../src/adapters/metrics/run-ledger.js";
import { cancelRun } from "../src/application/cancel-run.js";
import { runPipeline } from "../src/application/pipeline.js";
import type { PipelineDeps, PipelineEstimates } from "../src/application/pipeline.js";
import type {
  PlanCallResult,
  PipelineSteps,
  RetrieveCallResult,
  SynthesizeCallInput,
  SynthesizeCallResult,
  VerifyCallInput,
  VerifyCallResult,
} from "../src/application/pipeline-steps.js";
import { createSemaphore } from "../src/application/semaphore.js";
import type { SemaphoreHandle } from "../src/application/semaphore.js";
import type { ReportStats } from "../src/domain/claim.js";
import { appError } from "../src/domain/errors.js";
import type { AppError, AppErrorCode } from "../src/domain/errors.js";
import { err, ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { Run } from "../src/domain/run.js";
import type { RunConstraints, StepKind } from "../src/domain/run.js";
import type { DegradeReason, RunDegradedPayload, StepOutcome } from "../src/domain/run-event.js";
import { MetricsRegistry } from "../src/observability/metrics.js";
import type { RunStore } from "../src/ports/run-store.js";
import { createFakeClock } from "./support/fake-clock.js";
import type { FakeClock } from "./support/fake-clock.js";

/**
 * The scheduler, driven by a runner that writes real Step events and answers with
 * outcomes the test chose. Nothing here waits: the clock is fake, so a two-second
 * backoff costs one loop turn and the suite asserts the number instead.
 *
 * The fake runner writes its own events because that is the seam's contract — the
 * scheduler never writes `step.*`, and `outcomeOf` reads the log, so a runner that
 * only returned values would prove the terminal status on a log it had not kept.
 */

const RUN_ID = "run_pipeline";
const QUESTION = "how does fts5 rank";
const CONSTRAINT: RunConstraints = { maxRounds: 1, budgetUsd: 0.3 };
const CHEAP: PipelineEstimates = { round: 1_000, query: 100, synthesis: 1_000 };

/**
 * One round satisfies corroboration, so the reading loop stops at round 1 and the
 * only round left is the one a recovery may open.
 */
const ONE_ROUND: Partial<PipelineDeps> = { corroboration: { minEvidence: 1, minDocuments: 1 } };

interface RunnerScript {
  plan?(call: number): Result<PlanCallResult, AppError>;
  retrieve?(round: number, call: number): Result<RetrieveCallResult, AppError>;
  synthesize?(call: number): Result<SynthesizeCallResult, AppError>;
  verify?(call: number): Result<VerifyCallResult, AppError>;
  /** What the report's `step.ended` claims it cost, so an overrun can be settled. */
  readonly reportCostMicroUsd?: number;
  /** What each round's `step.ended` claims it cost, so a ledger can run low. */
  readonly roundCostMicroUsd?: number;
}

interface Harness {
  readonly runs: RunStore;
  readonly clock: FakeClock;
  /** The handle behind deps.llmSlots, kept so the test can watch the slots. */
  readonly slots: SemaphoreHandle;
  readonly deps: PipelineDeps;
  readonly calls: string[];
  readonly queriesSeen: (readonly string[])[];
  /** What the scheduler told the report step, so the budget decision is observable. */
  readonly synthInputs: readonly SynthesizeCallInput[];
  /** What the scheduler told the gate, so its upstream is observable. */
  readonly verifyInputs: readonly VerifyCallInput[];
}

const NO_DEGRADE: RunDegradedPayload | null = null;

/** Writes one attempt's three events, the way a real runner does. */
function writeStep(
  runs: RunStore,
  stepId: string,
  kind: StepKind,
  outcome: StepOutcome,
  attempt: number,
  code: AppErrorCode | null,
  at: number,
  usageMicroUsd?: number,
): void {
  const snapshot = runs.getRun(RUN_ID);
  assert.ok(snapshot.ok);

  if (!snapshot.value.steps.some((step) => step.id === stepId)) {
    const created = runs.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:${stepId}:created`,
      at,
      payload: {
        type: "step.created",
        step: {
          id: stepId,
          runId: RUN_ID,
          kind,
          inputHash: `hash-${stepId}`,
          status: "pending",
          attempts: 1,
          createdAt: at,
        },
      },
    });
    assert.ok(created.ok);
  }

  const running = runs.appendEvent(RUN_ID, {
    eventId: `${RUN_ID}:${stepId}:running:${String(attempt)}`,
    at,
    payload: { type: "step.status", stepId, status: "running", attempts: attempt },
  });
  assert.ok(running.ok);

  const ended = runs.appendEvent(RUN_ID, {
    eventId: `${RUN_ID}:${stepId}:ended:${String(attempt)}`,
    at,
    payload: {
      type: "step.ended",
      stepId,
      outcome,
      attempts: attempt,
      ...(code === null ? {} : { code }),
      ...(usageMicroUsd === undefined
        ? {}
        : { usage: { inputTokens: 0, outputTokens: 0, microUsd: usageMicroUsd }, pricingVersion: "test" }),
    },
  });
  assert.ok(ended.ok);
}

function harness(
  script: RunnerScript,
  constraints: RunConstraints = CONSTRAINT,
  overrides: Partial<PipelineDeps> = {},
): Harness {
  const runs = createMemoryRunStore();
  const clock = createFakeClock();
  const calls: string[] = [];
  const queriesSeen: (readonly string[])[] = [];
  const synthInputs: SynthesizeCallInput[] = [];
  const verifyInputs: VerifyCallInput[] = [];

  const run: Run = {
    id: RUN_ID,
    question: QUESTION,
    status: "queued",
    createdAt: clock.now(),
    constraints,
  };
  assert.ok(runs.createRun(run).ok);

  /** How many attempts the store has recorded for a step, so event ids never repeat. */
  const attemptOf = (stepId: string): number => {
    const snapshot = runs.getRun(RUN_ID);
    assert.ok(snapshot.ok);
    const step = snapshot.value.steps.find((candidate) => candidate.id === stepId);

    return step === undefined ? 1 : Math.max(step.attempts, 1);
  };

  let planCalls = 0;
  let synthCalls = 0;
  let verifyCalls = 0;
  const roundCalls = new Map<number, number>();

  /** The attempt number the log implies, so a runner's answer agrees with its events. */
  const numbered = <T extends { readonly attempts: number }>(
    answered: Result<T, AppError>,
    attempt: number,
  ): Result<T, AppError> => (answered.ok ? ok({ ...answered.value, attempts: attempt }) : answered);

  const steps: PipelineSteps = {
    plan: () => {
      planCalls += 1;
      calls.push("plan");
      const answered = script.plan?.(planCalls) ?? ok(planned());
      const attempt = attemptOf("plan");
      writeStep(
        runs,
        "plan",
        "plan",
        answered.ok ? answered.value.outcome : "failed",
        attempt,
        answered.ok ? answered.value.code : answered.error.code,
        clock.now(),
      );

      return Promise.resolve(numbered(answered, attempt));
    },

    retrieve: (input) => {
      const call = (roundCalls.get(input.round) ?? 0) + 1;
      roundCalls.set(input.round, call);
      calls.push(`retrieve-r${String(input.round)}`);
      queriesSeen.push([...input.queries]);

      const answered = script.retrieve?.(input.round, call) ?? ok(retrieved([{ documentId: "doc_1" }]));
      const stepId = `retrieve-r${String(input.round)}`;
      const attempt = attemptOf(stepId);
      writeStep(
        runs,
        stepId,
        "retrieve",
        answered.ok ? answered.value.outcome : "failed",
        attempt,
        answered.ok ? answered.value.code : answered.error.code,
        clock.now(),
        script.roundCostMicroUsd,
      );

      return Promise.resolve(numbered(answered, attempt));
    },

    synthesize: (input) => {
      synthCalls += 1;
      calls.push("synthesize");
      synthInputs.push({ ...input });
      const answered = script.synthesize?.(synthCalls) ?? ok(synthesized());
      const stepId = input.pass === 1 ? "synthesize" : `synthesize-r${String(input.round)}`;
      const attempt = attemptOf(stepId);
      writeStep(
        runs,
        stepId,
        "synthesize",
        answered.ok ? answered.value.outcome : "failed",
        attempt,
        answered.ok ? answered.value.code : answered.error.code,
        clock.now(),
        script.reportCostMicroUsd,
      );

      return Promise.resolve(numbered(answered, attempt));
    },

    verify: (input) => {
      verifyCalls += 1;
      calls.push("verify");
      verifyInputs.push({ ...input });
      const answered = script.verify?.(verifyCalls) ?? ok(verified());
      const stepId = input.pass === 1 ? "support-gate" : `support-gate-r${String(input.round)}`;
      const attempt = attemptOf(stepId);
      writeStep(
        runs,
        stepId,
        "support-gate",
        answered.ok ? answered.value.outcome : "failed",
        attempt,
        answered.ok ? answered.value.code : answered.error.code,
        clock.now(),
      );

      return Promise.resolve(numbered(answered, attempt));
    },
  };

  const slots = createSemaphore(1);
  assert.ok(slots.ok);

  return {
    runs,
    clock,
    slots: slots.value,
    calls,
    queriesSeen,
    synthInputs,
    verifyInputs,
    deps: { runs, clock, steps, llmSlots: slots.value, ...overrides },
  };
}

function planned(overrides: Partial<PlanCallResult> = {}): PlanCallResult {
  return {
    stepId: "plan",
    outcome: "succeeded",
    code: null,
    attempts: 1,
    degrade: NO_DEGRADE,
    queries: ["fts5 bm25", "fts5 ranking", "sqlite fts5 phrase"],
    outline: ["What fts5 is", "How it ranks"],
    source: "plan",
    outputHash: "plan-hash",
    ...overrides,
  };
}

function retrieved(
  evidence: readonly { documentId: string }[],
  overrides: Partial<RetrieveCallResult> = {},
): RetrieveCallResult {
  return {
    stepId: "retrieve-r1",
    outcome: "succeeded",
    code: null,
    attempts: 1,
    degrade: NO_DEGRADE,
    evidence,
    ...overrides,
  };
}

function synthesized(overrides: Partial<SynthesizeCallResult> = {}): SynthesizeCallResult {
  return {
    stepId: "synthesize",
    outcome: "succeeded",
    code: null,
    attempts: 1,
    degrade: NO_DEGRADE,
    hasReport: true,
    outputHash: "draft-hash",
    ...overrides,
  };
}

function verified(overrides: Partial<VerifyCallResult> = {}): VerifyCallResult {
  return {
    stepId: "support-gate",
    outcome: "succeeded",
    code: null,
    attempts: 1,
    degrade: NO_DEGRADE,
    hasReport: true,
    stats: judged(4, 0),
    ...overrides,
  };
}

/** What the gate counted: `kept` claims it stands behind, `refused` it dropped. */
function judged(kept: number, refused: number): ReportStats {
  return {
    claimsTotal: kept,
    unsupportedTotal: refused,
    citationOffered: kept,
    citationResolved: kept,
    citationResolveRatio: 1,
    byReason: { no_citation: refused, missing_evidence: 0, offset_mismatch: 0, source_gone: 0 },
  };
}

function degradedWith(reason: DegradeReason): RunDegradedPayload {
  return { type: "run.degraded", reason, atRound: 0, detail: `${reason} happened` };
}

function degradeReasons(runs: RunStore): DegradeReason[] {
  const events = runs.listEvents(RUN_ID);
  assert.ok(events.ok);

  return events.value.flatMap((event) =>
    event.payload.type === "run.degraded" ? [event.payload.reason] : [],
  );
}

function degradeDetails(runs: RunStore): string[] {
  const events = runs.listEvents(RUN_ID);
  assert.ok(events.ok);

  return events.value.flatMap((event) =>
    event.payload.type === "run.degraded" ? [event.payload.detail] : [],
  );
}

function statusOf(runs: RunStore): string {
  const snapshot = runs.getRun(RUN_ID);
  assert.ok(snapshot.ok);

  return snapshot.value.run.status;
}

function runStatuses(runs: RunStore): string[] {
  const events = runs.listEvents(RUN_ID);
  assert.ok(events.ok);

  return events.value.flatMap((event) =>
    event.payload.type === "run.status" ? [event.payload.status] : [],
  );
}

describe("the pipeline", () => {
  it("plans, reads one round, and reports: succeeded", async () => {
    const wired = harness({});

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("succeeded");
    expect(outcome.value.rounds).toBe(1);
    expect(outcome.value.degraded).toEqual([]);
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "synthesize", "verify"]);
    expect(statusOf(wired.runs)).toBe("succeeded");
  });

  it("moves the run into running before the first step, and writes the terminal status once", async () => {
    const wired = harness({});

    await runPipeline(RUN_ID, wired.deps);

    expect(runStatuses(wired.runs)).toEqual(["running", "succeeded"]);
  });

  it("numbers its degrades after the ones a resumed log already has", async () => {
    // What a killed process leaves behind: the run is running, and one degrade
    // already sits under `${runId}:degraded:0`. A resumed scheduler that counted
    // from zero would try to write that id again and be refused.
    const wired = harness({ retrieve: () => ok(retrieved([], { outcome: "failed", code: "E_FETCH_BLOCKED" })) });
    assert.ok(
      wired.runs.appendEvent(RUN_ID, {
        eventId: `${RUN_ID}:run:running`,
        at: wired.clock.now(),
        payload: { type: "run.status", status: "running" },
      }).ok,
    );
    assert.ok(
      wired.runs.appendEvent(RUN_ID, {
        eventId: `${RUN_ID}:degraded:0`,
        at: wired.clock.now(),
        payload: {
          type: "run.degraded",
          reason: "budget_query_halved",
          atRound: 1,
          detail: "written by the process that stopped",
        },
      }).ok,
    );

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok, outcome.ok ? "" : `${outcome.error.code}: ${outcome.error.message}`);
    expect(outcome.value.status).toBe("degraded");
    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    expect(events.value.filter((event) => event.payload.type === "run.degraded").map((event) => event.eventId)).toEqual([
      `${RUN_ID}:degraded:0`,
      `${RUN_ID}:degraded:1`,
    ]);
    expect(degradeReasons(wired.runs)).toEqual(["budget_query_halved", "round_failed"]);
  });

  it("keeps reading while corroboration is short, and stops at maxRounds", async () => {
    // One passage per round, five required: the run uses both permitted rounds.
    const wired = harness({}, { maxRounds: 2, budgetUsd: 1 });
    const deps: PipelineDeps = {
      ...wired.deps,
      estimates: CHEAP,
      corroboration: { minEvidence: 5, minDocuments: 2 },
    };

    const outcome = await runPipeline(RUN_ID, deps);

    assert.ok(outcome.ok);
    expect(outcome.value.rounds).toBe(2);
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "retrieve-r2", "synthesize", "verify"]);
  });

  it("judges corroboration over every round so far, not the last one", async () => {
    // Five passages a round from two documents, eight required: neither round is
    // enough on its own, the two together are — so the run must stop at round 2,
    // not burn maxRounds.
    let round = 0;
    const wired = harness(
      {
        retrieve: () => {
          round += 1;
          return ok(
            retrieved([
              { documentId: `doc_${String(round)}a` },
              { documentId: `doc_${String(round)}a` },
              { documentId: `doc_${String(round)}a` },
              { documentId: `doc_${String(round)}b` },
              { documentId: `doc_${String(round)}b` },
            ]),
          );
        },
      },
      { maxRounds: 4, budgetUsd: 1 },
    );

    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      estimates: CHEAP,
      corroboration: { minEvidence: 8, minDocuments: 2 },
    });

    assert.ok(outcome.ok);
    expect(outcome.value.rounds).toBe(2);
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "retrieve-r2", "synthesize", "verify"]);
  });

  it("tells the report step whether its reserve can pay at all", async () => {
    // A budget of one thousand micro dollars cannot hold a report reserve of 1.5x900,
    // so `carveReserve` sets it aside as zero and the report is the checklist.
    const wired = harness({}, { maxRounds: 1, budgetUsd: 0.001 });

    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      estimates: { round: 100, query: 10, synthesis: 900 },
    });

    assert.ok(outcome.ok);
    expect(wired.synthInputs).toHaveLength(1);
    expect(wired.synthInputs[0]?.affordable).toBe(false);
  });

  it("settles the report against its reserve and records what it cost beyond it", async () => {
    // Reserve is 1.5 x 1_000 = 1_500; the report claims 2_000.
    const wired = harness({ reportCostMicroUsd: 2_000 });

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, estimates: CHEAP });

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("degraded");
    expect(degradeReasons(wired.runs)).toContain("budget_overrun");
    // The overrun is charged, not absorbed: the log says what was really spent,
    // and the report was asked for only once.
    expect(wired.calls.filter((call) => call === "synthesize")).toHaveLength(1);
  });

  it("records a report that fitted its reserve without calling it an overrun", async () => {
    const wired = harness({ reportCostMicroUsd: 1_200 });

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, estimates: CHEAP });

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("succeeded");
    expect(degradeReasons(wired.runs)).toEqual([]);
  });

  it("stops reading as soon as corroboration is met", async () => {
    const wired = harness(
      { retrieve: () => ok(retrieved([{ documentId: "doc_1" }, { documentId: "doc_2" }])) },
      { maxRounds: 3, budgetUsd: 1 },
    );

    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      estimates: CHEAP,
      corroboration: { minEvidence: 2, minDocuments: 2 },
    });

    assert.ok(outcome.ok);
    expect(outcome.value.rounds).toBe(1);
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "synthesize", "verify"]);
  });

  it("records the degrade the plan asked for, and ends degraded", async () => {
    const wired = harness({
      plan: () => ok(planned({ source: "rewriter", degrade: degradedWith("plan_degraded") })),
    });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("degraded");
    expect(outcome.value.degraded).toEqual(["plan_degraded"]);
    expect(degradeReasons(wired.runs)).toEqual(["plan_degraded"]);
  });

  it("ends failed when no report was produced", async () => {
    const wired = harness({
      synthesize: () => ok(synthesized({ outcome: "skipped", hasReport: false })),
    });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("failed");
    expect(outcome.value.hasReport).toBe(false);
    expect(statusOf(wired.runs)).toBe("failed");
  });

  it("does not open a round the budget cannot afford, and still reports", async () => {
    const wired = harness({});

    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      estimates: { round: 200_000, query: 100, synthesis: 120_000 },
    });

    assert.ok(outcome.ok);
    expect(wired.calls).toEqual(["plan", "synthesize", "verify"]);
    expect(degradeReasons(wired.runs)).toEqual(["budget_no_new_round"]);
    expect(outcome.value.status).toBe("degraded");
  });

  it("halves a round's queries when the full width does not fit, and searches the half", async () => {
    const wired = harness({}, { maxRounds: 1, budgetUsd: 1 });

    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      // 820_000 spendable after the report's reserve: three queries at 300_000 do
      // not fit, one does.
      estimates: { round: 1_000, query: 300_000, synthesis: 120_000 },
    });

    assert.ok(outcome.ok);
    expect(degradeReasons(wired.runs)).toEqual(["budget_query_halved"]);
    expect(wired.queriesSeen).toHaveLength(1);
    expect(wired.queriesSeen[0]).toHaveLength(1);
  });

  it("hands the gate the draft the report step just wrote", async () => {
    const wired = harness({ synthesize: () => ok(synthesized({ outputHash: "draft-hash-42" })) });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    // The gate's identity is derived from the draft, so the scheduler passes the
    // digest the step reported rather than re-reading a table it does not own.
    expect(wired.verifyInputs.map((input) => input.upstreamHash)).toEqual(["draft-hash-42"]);
  });

  it("fails the run when the gate publishes no report, and keeps the gate's own code", async () => {
    const wired = harness({
      verify: () => ok(verified({ outcome: "failed", code: "E_NO_SUPPORTED_CLAIM", hasReport: false })),
    });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    // The code is the run's answer, not a generic failure: "everything was refused"
    // is a drafting problem, and the operator is sent there (ADR-0021).
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_NO_SUPPORTED_CLAIM");
    }
    expect(statusOf(wired.runs)).toBe("failed");
    expect(runStatuses(wired.runs)).toEqual(["running", "failed"]);
  });

  it("does not invent a reason when the gate publishes nothing and names none", async () => {
    const wired = harness({});
    // A port that answers "failed, no code, no report" is a runner breaking its own
    // contract (`step.ended` refuses a failed step without a code), so it is staged
    // here rather than in the script: there is no honest event to write.
    const contractBreaking = {
      ...wired.deps.steps,
      verify: (): Promise<Result<VerifyCallResult, AppError>> =>
        Promise.resolve(ok(verified({ outcome: "failed", code: null, hasReport: false }))),
    };

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, steps: contractBreaking });

    // Reporting `E_NO_SUPPORTED_CLAIM` here would be the scheduler guessing, and
    // guessing "nothing was supportable" hides a bug behind a quality signal.
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_INTERNAL");
    }
    expect(statusOf(wired.runs)).toBe("failed");
  });

  it("does not gate a draft that was never written", async () => {
    const wired = harness({
      synthesize: () => ok(synthesized({ outcome: "failed", code: "E_NO_EVIDENCE", hasReport: false, outputHash: null })),
    });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("failed");
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "synthesize"]);
  });

  it("treats a failed round as a degrade rather than the end of the run", async () => {
    const wired = harness({
      retrieve: () => ok(retrieved([], { outcome: "failed", code: "E_FETCH_BLOCKED" })),
    });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    expect(degradeReasons(wired.runs)).toEqual(["round_failed"]);
    // A policy refusal is not retried: one call, then the report.
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "synthesize", "verify"]);
    expect(outcome.value.status).toBe("degraded");
  });

  it("retries a transport failure with the policy's backoff, and says so in the log", async () => {
    const wired = harness({
      retrieve: (_round, call) =>
        call === 1
          ? ok(retrieved([], { outcome: "failed", code: "E_SEARCH_TIMEOUT" }))
          : ok(retrieved([{ documentId: "doc_1" }])),
    });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("succeeded");

    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    const retries = events.value.flatMap((event) =>
      event.payload.type === "step.retried" ? [event.payload] : [],
    );

    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      stepId: "retrieve-r1",
      attempt: 2,
      retryClass: "transport",
      delayMs: 500,
      cause: "E_SEARCH_TIMEOUT",
    });
    expect(wired.clock.waits).toEqual([500]);
    expect(wired.calls.filter((call) => call === "retrieve-r1")).toHaveLength(2);
  });

  it("retries a semantic failure once, with no wait", async () => {
    const wired = harness({
      synthesize: (call) =>
        call === 1
          ? ok(synthesized({ outcome: "failed", code: "E_LLM_SCHEMA", hasReport: false }))
          : ok(synthesized()),
    });

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, estimates: CHEAP });

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("succeeded");
    expect(wired.clock.waits).toEqual([]);
    expect(wired.calls.filter((call) => call === "synthesize")).toHaveLength(2);
  });

  it("gives up after the transport budget of two retries", async () => {
    const wired = harness({
      retrieve: () => ok(retrieved([], { outcome: "failed", code: "E_FETCH_FAILED" })),
    });

    await runPipeline(RUN_ID, wired.deps);

    // Three attempts: the first, and the two retries the policy allows.
    expect(wired.calls.filter((call) => call === "retrieve-r1")).toHaveLength(3);
    expect(wired.clock.waits).toEqual([500, 1000]);
  });

  it("waits as long as the provider asked, when that is longer than the backoff", async () => {
    const wired = harness({
      retrieve: (_round, call) =>
        call === 1
          ? ok(
              retrieved([], {
                outcome: "failed",
                code: "E_SEARCH_TIMEOUT",
                // What a 429's `Retry-After: 3` became in the adapter.
                retryAfterMs: 3_000,
              }),
            )
          : ok(retrieved([{ documentId: "doc_1" }])),
    });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("succeeded");

    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    const retries = events.value.flatMap((event) =>
      event.payload.type === "step.retried" ? [event.payload] : [],
    );

    // The log's wait is the header's, not the policy's 500: a provider that asks
    // for three seconds is left alone for three, because asking again sooner is
    // how a key gets revoked.
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ stepId: "retrieve-r1", delayMs: 3_000 });
    expect(wired.clock.waits).toEqual([3_000]);
  });

  it("holds the failure instead of retrying when the provider asks for longer than five seconds", async () => {
    const wired = harness({
      retrieve: () => ok(retrieved([], { outcome: "failed", code: "E_SEARCH_QUOTA", retryAfterMs: 60_000 })),
    });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    // One attempt and no wait: the retry was declined, so the round failed once
    // rather than twice, and the run kept the evidence it had.
    expect(wired.calls.filter((call) => call === "retrieve-r1")).toHaveLength(1);
    expect(wired.clock.waits).toEqual([]);

    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    expect(events.value.filter((event) => event.payload.type === "step.retried")).toEqual([]);
    expect(degradeReasons(wired.runs)).toEqual(["round_failed"]);
  });

  it("takes the model slot for the plan and the report, and never for a round", async () => {
    const wired = harness({});
    const seen: number[] = [];

    // Wraps the runner from *inside* the scheduler's slot, so a held slot is
    // visible as one in use while the step runs.
    const observing: PipelineSteps = {
      plan: (input) => {
        seen.push(wired.slots.stats().inUse);

        return wired.deps.steps.plan(input);
      },
      retrieve: (input) => {
        seen.push(wired.slots.stats().inUse);

        return wired.deps.steps.retrieve(input);
      },
      synthesize: (input) => {
        seen.push(wired.slots.stats().inUse);

        return wired.deps.steps.synthesize(input);
      },
      verify: (input) => {
        seen.push(wired.slots.stats().inUse);

        return wired.deps.steps.verify(input);
      },
    };

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, steps: observing });

    assert.ok(outcome.ok);
    // The gate holds no slot: it calls no model, so `0` is the assertion that the
    // scheduler did not wrap it the way it wraps the two steps that spend.
    expect(seen).toEqual([1, 0, 1, 0]);
  });

  it("ends a cancelled run as cancelled, not as an error the caller has to decode", async () => {
    const wired = harness({});
    const held = await wired.slots.acquire();
    assert.ok(held.ok);

    const controller = new AbortController();
    const running = runPipeline(RUN_ID, { ...wired.deps, signal: controller.signal });

    controller.abort();
    const outcome = await running;

    // The status is the answer; the exit code comes from the status table.
    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("cancelled");
    expect(statusOf(wired.runs)).toBe("cancelled");
  });

  it("stops when the cancel lands while the run waits out a backoff", async () => {
    const wired = harness({
      // A step that answers "failed" (a readable outcome) with a retryable code,
      // so the scheduler is the one that decides to wait before trying again.
      plan: () => ok(planned({ outcome: "failed", code: "E_LLM_TIMEOUT", outputHash: null })),
    });

    const controller = new AbortController();
    // The abort happens *inside* the wait, which is the moment a real Ctrl-C is
    // most likely to arrive: the run is doing nothing but counting milliseconds.
    const interrupted: typeof wired.clock = {
      ...wired.clock,
      sleep: (ms, signal) => {
        controller.abort();

        return wired.clock.sleep(ms, signal);
      },
    };

    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      clock: interrupted,
      signal: controller.signal,
    });

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("cancelled");
    expect(statusOf(wired.runs)).toBe("cancelled");
    // One attempt, then the wait it never came back from: no second call.
    expect(wired.calls).toEqual(["plan"]);
    expect(wired.clock.waits).toEqual([500]);
  });

  it("stops when the cancel lands while a model call is being read", async () => {
    const controller = new AbortController();
    const wired = harness({
      plan: () => {
        // What an adapter does when its fetch is aborted mid-stream.
        controller.abort();

        return err(appError("E_CANCELLED", "the read was cut short", { reason: "cancelled" }));
      },
    });

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, signal: controller.signal });

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("cancelled");
    expect(wired.calls).toEqual(["plan"]);
    expect(degradeReasons(wired.runs)).toEqual([]);
  });

  it("exits by the verdict already in the log when its own cancel lost the race", async () => {
    const wired = harness({
      plan: () => ok(planned({ outcome: "failed", code: "E_LLM_TIMEOUT", outputHash: null })),
    });

    const controller = new AbortController();
    // The signal's handler wrote `cancelled` before aborting, so the scheduler's
    // terminal write meets an event id that already exists. The log's verdict
    // wins, and the conflict is not reported as the run's outcome.
    const racing: typeof wired.clock = {
      ...wired.clock,
      sleep: (ms, signal) => {
        assert.ok(cancelRun({ runs: wired.runs, clock: wired.clock }, { runId: RUN_ID }).ok);
        controller.abort();

        return wired.clock.sleep(ms, signal);
      },
    };

    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      clock: racing,
      signal: controller.signal,
    });

    assert.ok(outcome.ok);
    expect(outcome.value.status).toBe("cancelled");
    expect(statusOf(wired.runs)).toBe("cancelled");
  });

  it("reads one more round and answers again when the gate refused more than 30%", async () => {
    const wired = harness(
      {
        // A third of the first draft did not survive; the revision's every claim does.
        verify: (call) => ok(verified(call === 1 ? { stats: judged(2, 1) } : { stats: judged(4, 0) })),
      },
      { maxRounds: 3, budgetUsd: 1 },
    );

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, ...ONE_ROUND, estimates: CHEAP });

    assert.ok(outcome.ok);
    expect(wired.calls).toEqual([
      "plan",
      "retrieve-r1",
      "synthesize",
      "verify",
      "retrieve-r2",
      "synthesize",
      "verify",
    ]);
    // The revision covers both rounds, and says so in its input: the second draft is
    // a different step, not a second attempt at the first one.
    expect(wired.synthInputs.map((input) => [input.pass, input.round])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(wired.verifyInputs.map((input) => input.pass)).toEqual([1, 2]);
    expect(outcome.value.rounds).toBe(2);
    // The revision was clean, so nothing was given up.
    expect(outcome.value.status).toBe("succeeded");
    expect(degradeReasons(wired.runs)).toEqual([]);
  });

  it("recovers at most once: a second judgement still over 30% is not re-read", async () => {
    const wired = harness(
      { verify: () => ok(verified({ stats: judged(2, 1) })) },
      { maxRounds: 5, budgetUsd: 1 },
    );

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, ...ONE_ROUND, estimates: CHEAP });

    assert.ok(outcome.ok);
    expect(wired.calls.filter((call) => call === "retrieve-r2")).toHaveLength(1);
    expect(wired.calls.filter((call) => call === "verify")).toHaveLength(2);
    expect(degradeReasons(wired.runs)).toEqual(["unsupported_unrecovered"]);
    // The report exists; the log says it is thinner than the run wanted.
    expect(outcome.value.hasReport).toBe(true);
    expect(outcome.value.status).toBe("degraded");
  });

  it("reports the thin report when no round is left to recover with", async () => {
    // One round is the whole allowance, so a refusal has nowhere to be read again.
    const wired = harness({ verify: () => ok(verified({ stats: judged(2, 1) })) });

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "synthesize", "verify"]);
    expect(degradeReasons(wired.runs)).toEqual(["unsupported_unrecovered"]);
    expect(outcome.value.status).toBe("degraded");

    const notes = degradeDetails(wired.runs);
    expect(notes[0]).toContain("30%");
  });

  it("does not spend a round it cannot also pay the second answer with", async () => {
    const wired = harness(
      // The round reads at nine tenths of the budget, so what is left cannot pay for
      // another round and the report reserve behind it.
      { roundCostMicroUsd: 990_000, verify: () => ok(verified({ stats: judged(2, 1) })) },
      { maxRounds: 3, budgetUsd: 1 },
    );

    // One round fits the budget; a round plus a report reserve behind it does not.
    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      ...ONE_ROUND,
      estimates: { round: 900_000, query: 100, synthesis: 1_000 },
    });

    assert.ok(outcome.ok);
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "synthesize", "verify"]);
    // Two notes, because both are true: the reading loop could not afford another
    // round, and the salvage it would have needed is what that round costs.
    expect(degradeReasons(wired.runs)).toEqual(["budget_no_new_round", "unsupported_unrecovered"]);
    expect(outcome.value.status).toBe("degraded");
  });

  it("keeps the report it published when the revision is refused entirely", async () => {
    const wired = harness(
      {
        verify: (call) =>
          ok(
            call === 1
              ? verified({ stats: judged(2, 1) })
              : verified({ outcome: "failed", code: "E_NO_SUPPORTED_CLAIM", hasReport: false, stats: judged(0, 3) }),
          ),
      },
      { maxRounds: 3, budgetUsd: 1 },
    );

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, ...ONE_ROUND, estimates: CHEAP });

    // A revision that publishes nothing does not take the first report away: the run
    // still has a deliverable, and the log says the salvage failed.
    assert.ok(outcome.ok);
    expect(outcome.value.hasReport).toBe(true);
    expect(outcome.value.status).toBe("degraded");
    expect(degradeReasons(wired.runs)).toEqual(["unsupported_unrecovered"]);
  });

  it("recovers a first draft the gate refused entirely, instead of failing on it", async () => {
    const wired = harness(
      {
        verify: (call) =>
          ok(
            call === 1
              ? verified({ outcome: "failed", code: "E_NO_SUPPORTED_CLAIM", hasReport: false, stats: judged(0, 3) })
              : verified({ stats: judged(3, 0) }),
          ),
      },
      { maxRounds: 3, budgetUsd: 1 },
    );

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, ...ONE_ROUND, estimates: CHEAP });

    // Nothing survived the first judgement, so there is no report to publish — but
    // 100% refused is the case the recovery exists for, and the run tries once.
    assert.ok(outcome.ok);
    expect(outcome.value.hasReport).toBe(true);
    expect(wired.calls.filter((call) => call === "verify")).toHaveLength(2);
  });

  it("leaves a finished run alone instead of rewriting its outcome", async () => {
    const wired = harness({});
    const first = await runPipeline(RUN_ID, wired.deps);
    assert.ok(first.ok);

    const again = await runPipeline(RUN_ID, wired.deps);

    assert.ok(again.ok);
    expect(again.value.status).toBe("succeeded");
    expect(wired.calls).toEqual(["plan", "retrieve-r1", "synthesize", "verify"]);
  });

  it("reports an unknown run instead of inventing one", async () => {
    const wired = harness({});
    const outcome = await runPipeline("run_nobody", wired.deps);

    assert.ok(!outcome.ok);
    expect(outcome.error.code).toBe("E_STORE_NOT_FOUND");
  });

  it("surfaces a store that refuses to write the run's own status", async () => {
    const wired = harness({});
    const broken: RunStore = {
      ...wired.runs,
      appendEvent: (runId, draft) =>
        draft.payload.type === "run.status"
          ? err(appError("E_STORE_BUSY", "the database is locked"))
          : wired.runs.appendEvent(runId, draft),
    };

    const outcome = await runPipeline(RUN_ID, { ...wired.deps, runs: broken });

    assert.ok(!outcome.ok);
    expect(outcome.error.code).toBe("E_STORE_BUSY");
    // The run never started: nothing was planned.
    expect(wired.calls).toEqual([]);
  });
});

/**
 * The ledger: the run's own numbers, written by the process that produced them,
 * before the run says how it ended. A reader that finds `run.metrics` after the
 * terminal status would be reading a snapshot of a run that had already stopped.
 */
describe("the run's own ledger", () => {
  it("writes the ledger once, ahead of the terminal status, and says how long it took", async () => {
    const registry = new MetricsRegistry();
    const hits = registry.counter("msa_source_hit_total", "Hits per outcome.", ["outcome"]);
    hits.inc({ outcome: "hit" }, 2);

    const wired = harness({}, CONSTRAINT, { ...ONE_ROUND, ledger: createRunLedger({ registry }) });
    wired.clock.advance(3_000);

    const outcome = await runPipeline(RUN_ID, wired.deps);
    assert.ok(outcome.ok);

    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    const types = events.value.map((one) => one.payload.type);
    const ledgerAt = types.indexOf("run.metrics");
    const terminalAt = types.lastIndexOf("run.status");

    assert.ok(ledgerAt > 0, "the ledger is a fact in the log");
    assert.equal(ledgerAt, terminalAt - 1, "it is written immediately before the terminal status");
    assert.equal(types.filter((type) => type === "run.metrics").length, 1, "exactly one ledger");

    const ledger = events.value[ledgerAt]?.payload;
    assert.ok(ledger?.type === "run.metrics");
    assert.deepEqual(ledger.counters, [
      { family: "msa_source_hit_total", labels: { outcome: "hit" }, value: 2 },
    ]);
    const duration = ledger.histograms.find((one) => one.family === "msa_run_duration_seconds");
    assert.ok(duration !== undefined, "the run reports how long it took");
    assert.equal(duration.count, 1);
    assert.equal(duration.sum, 3, "three seconds of fake clock is three seconds of run");

    const snapshot = wired.runs.getRun(RUN_ID);
    assert.ok(snapshot.ok);
    assert.equal(snapshot.value.metricsReported, true, "the projection remembers the ledger exists");
  });

  it("reports no ledger for a run that was already over", async () => {
    const registry = new MetricsRegistry();
    const wired = harness({}, CONSTRAINT, { ...ONE_ROUND, ledger: createRunLedger({ registry }) });
    assert.ok((await runPipeline(RUN_ID, wired.deps)).ok);

    // A second start is refused by the terminal status, not by the ledger: the
    // point here is that it does not append a second `run.metrics` either.
    assert.ok((await runPipeline(RUN_ID, wired.deps)).ok);

    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    expect(events.value.filter((one) => one.payload.type === "run.metrics")).toHaveLength(1);
  });

  it("finds the ledger a previous process left, instead of claiming none was reported", async () => {
    const registry = new MetricsRegistry();
    const wired = harness({}, CONSTRAINT, { ...ONE_ROUND, ledger: createRunLedger({ registry }) });
    wired.clock.advance(3_000);

    // A process that wrote its ledger and died before the terminal status: the log
    // already holds numbers, read a moment before this one reads its own.
    assert.ok(
      wired.runs.appendEvent(RUN_ID, {
        eventId: "ev_running",
        at: wired.clock.now(),
        payload: { type: "run.status", status: "running" },
      }).ok,
    );
    assert.ok(
      wired.runs.appendEvent(RUN_ID, {
        eventId: `${RUN_ID}:metrics`,
        at: wired.clock.now(),
        payload: {
          type: "run.metrics",
          counters: [],
          histograms: [
            {
              family: "msa_run_duration_seconds",
              labels: {},
              bounds: [1, 5],
              bucketCounts: [0, 1],
              sum: 0.5,
              count: 1,
            },
          ],
        },
      }).ok,
    );

    // This process's numbers differ (a different clock reading), so the fixed
    // event id is a conflicting replay — and the answer must come from the log,
    // which does hold a ledger, rather than from the refusal.
    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    assert.equal(outcome.value.metricsReported, true, "the log's ledger is the answer, not this process's silence");

    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    expect(events.value.filter((one) => one.payload.type === "run.metrics")).toHaveLength(1);
  });

  it("finishes without a ledger when nobody keeps one", async () => {
    const wired = harness({});

    const outcome = await runPipeline(RUN_ID, wired.deps);

    assert.ok(outcome.ok);
    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    expect(events.value.some((one) => one.payload.type === "run.metrics")).toBe(false);
  });

  /**
   * `step.summary` is a reading of the log written at the scheduler's seam, so the
   * two things worth proving are that a retried step leaves one line per attempt
   * (not one per step) and that the identities it carries came from the events
   * rather than from a second stopwatch.
   */
  it("writes exactly one step.summary per attempt, with the code only when it failed", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "info", sink: { write: (line) => lines.push(line) } });

    const wired = harness(
      {
        retrieve: (_round, call) =>
          call === 1
            ? ok(retrieved([], { outcome: "failed", code: "E_SEARCH_TIMEOUT" }))
            : ok(retrieved([{ documentId: "doc_1" }])),
        roundCostMicroUsd: 250,
      },
      CONSTRAINT,
      { logger },
    );

    const outcome = await runPipeline(RUN_ID, wired.deps);
    assert.ok(outcome.ok);

    const summaries = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record["msg"] === "step.summary");

    expect(summaries.map((record) => record["kind"])).toEqual([
      "plan",
      "retrieve",
      "retrieve",
      "synthesize",
      "support-gate",
    ]);

    const [, firstRound, secondRound] = summaries;
    expect(firstRound).toMatchObject({ round: 1, outcome: "failed", attempts: 1, code: "E_SEARCH_TIMEOUT" });
    expect(secondRound).toMatchObject({ round: 1, outcome: "succeeded", attempts: 2, microUsd: 250 });
    expect("code" in (secondRound ?? {})).toBe(false);

    // The spent number is the one the step's own `step.ended` carries.
    const events = wired.runs.listEvents(RUN_ID);
    assert.ok(events.ok);
    const spent = events.value.flatMap((event) =>
      event.payload.type === "step.ended" && event.payload.usage !== undefined
        ? [event.payload.usage.microUsd]
        : [],
    );
    expect(spent).toContain(250);
    expect(secondRound?.["microUsd"]).toBe(250);

    // Every line knows its step, and the run id travels on it like every other line.
    expect(firstRound?.["step_id"]).toBe("retrieve-r1");
    expect(firstRound?.["run_id"]).toBe(RUN_ID);
  });

  it("still writes a line when the step never recorded an attempt", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "info", sink: { write: (line) => lines.push(line) } });
    const wired = harness({}, CONSTRAINT, { logger });

    const outcome = await runPipeline(RUN_ID, {
      ...wired.deps,
      steps: {
        ...wired.deps.steps,
        plan: () => Promise.resolve(err(appError("E_STORE_BUSY", "the log refused the step"))),
      },
    });

    assert.ok(!outcome.ok);
    const summaries = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record["msg"] === "step.summary");

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ kind: "plan", outcome: "failed", code: "E_STORE_BUSY" });
  });
});
