import {
  carveReserve,
  decideBudget,
  openBudget,
  reserveFor,
  settleSynthesis,
  spendableOf,
} from "../domain/budget.js";
import type { BudgetLedger } from "../domain/budget.js";
import { overRefused, RECOVERY_REFUSAL_PERCENT } from "../domain/claim.js";
import { corroborationOf } from "../domain/corroboration.js";
import type { CorroborationRequirement, DocumentedItem } from "../domain/corroboration.js";
import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { outcomeOf } from "../domain/outcome.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { DegradeReason, RunDegradedPayload, RunEvent, RunEventDraft } from "../domain/run-event.js";
import { stepRetriedEventId } from "../domain/step-key.js";
import { isTerminalStatus } from "../domain/status.js";
import type { RunStatus } from "../domain/status.js";
import type { Clock } from "../ports/clock.js";
import type { Logger } from "../ports/logger.js";
import type { RunLedgerPort } from "../ports/run-ledger.js";
import type { RunStore } from "../ports/run-store.js";
import type { Telemetry } from "../ports/telemetry.js";

import type { PipelineSteps, RetrieveCallResult, StepCall, VerifyCallResult } from "./pipeline-steps.js";
import { cancelledWhileWaiting, retriesFor, retryClassOf, waitForRetry } from "./retry.js";
import { DEFAULT_RETRY } from "./retry.js";
import type { RetryPolicy } from "./retry.js";
import { usageOf } from "./run-usage.js";
import type { Semaphore } from "./semaphore.js";
import { STEP_SUMMARY_MESSAGE, stepSummaryOf } from "./step-summary.js";
import type { StepSummarySeed } from "./step-summary.js";

/**
 * The scheduler: the four things ADR-0006 says a scheduler does — parallel,
 * retry, budget, cancel — and nothing else.
 *
 * **The pipeline is fixed, and that is the design.** A plan, up to `maxRounds`
 * rounds, one report, in that order. A DAG engine would let a plan fan out into
 * four concurrent searches; it would also mean resume has to understand a graph
 * and the budget has to price edges. Here every stage is a Step, and a Step is
 * the unit a resume can honour.
 *
 * **Who decides what.** A step runner knows how one step happens and answers
 * with its outcome, its attempt number and the degrade it implies. The
 * scheduler decides whether the next one runs — budget first, then corroboration
 * — because those are facts about the run, not about a step. It is the only
 * writer of `run.degraded`, and the terminal status is written once, by
 * `outcomeOf`, from the log as it then stands (ADR-0012).
 *
 * **Money is never counted here.** The ledger's spend is refolded from
 * `step.ended` events after every step, so a crash cannot leave a total that
 * disagrees with the facts that produced it (ADR-0007).
 */

/** What each step is assumed to cost before it runs: a ceiling, settled after (ADR-0009). */
export interface PipelineEstimates {
  /** One round, all its searches and fetches. */
  readonly round: number;
  /** One query inside a round: halving a round halves this. */
  readonly query: number;
  /** The report call, whose money is carved out of the ledger once the plan exists. */
  readonly synthesis: number;
}

/**
 * Reviewed ceilings in micro dollars: a round is assumed to cost two cents and
 * the report twelve — the report sees every passage at once, so its prompt is
 * the big one. These are ceilings for the *decision*, not prices: what a run
 * spent is whatever the provider reported, folded from `step.ended`.
 */
export const DEFAULT_ESTIMATES: PipelineEstimates = {
  round: 20_000,
  query: 2_500,
  synthesis: 120_000,
};

export interface PipelineDeps {
  readonly runs: RunStore;
  readonly clock: Clock;
  readonly steps: PipelineSteps;
  /**
   * The model's slots: one in production. Every step that spends a model call
   * takes one, so two steps cannot be talking to the provider at once and the
   * run's spend stays attributable call by call.
   */
  readonly llmSlots: Semaphore;
  readonly retry?: RetryPolicy;
  readonly estimates?: PipelineEstimates;
  readonly corroboration?: CorroborationRequirement;
  /**
   * What the run reports about itself when it stops. Absent when nothing keeps a
   * ledger — a suite about the schedule, a resumed run whose numbers lived in a
   * process that is gone. A ledger is reported once, before the terminal status,
   * never as a substitute for it (ADR-0023).
   */
  readonly ledger?: RunLedgerPort;
  /** The run was asked to stop: steps see it, waits honour it, the status says so. */
  readonly signal?: AbortSignal | undefined;
  /**
   * Where the run's span goes. Absent in tests and in a build with no endpoint,
   * where the four wrappers are the identity and a span costs nothing (ADR-0024).
   */
  readonly telemetry?: Telemetry | undefined;
  /**
   * Where a step's one line goes. The line is a reading of the log, written at the
   * seam both the CLI and the API drive a run through, so the two cannot drift
   * into different summaries of the same attempt.
   */
  readonly logger?: Logger | undefined;
}

export interface PipelineOutcome {
  readonly runId: string;
  readonly status: RunStatus;
  /** How many rounds actually ran. */
  readonly rounds: number;
  readonly degraded: readonly DegradeReason[];
  readonly hasReport: boolean;
  /** Whether the log got a `run.metrics` from this run: false when nothing kept one. */
  readonly metricsReported: boolean;
}

/**
 * What one round came to. `stopped` is a budget decision taken before any query
 * was sent — the round's degrade is already in the log — and `cancelled` is the
 * operator's, which outranks whatever the round had read.
 */
interface RoundRun {
  readonly kind: "ran" | "stopped" | "cancelled";
  readonly ledger: BudgetLedger;
  /** The queries this round sent, or would have: a halving carries to the next one. */
  readonly queries: readonly string[];
  readonly evidence: readonly DocumentedItem[];
}

/**
 * What one pass at the report came to. `no_draft` is "the step wrote nothing",
 * which the log already explains; `cancelled` is the operator's answer, which is
 * not a judgement of the draft.
 */
type ReportPass =
  | { readonly kind: "judged"; readonly ledger: BudgetLedger; readonly verdict: VerifyCallResult }
  | { readonly kind: "no_draft"; readonly ledger: BudgetLedger }
  | { readonly kind: "cancelled"; readonly ledger: BudgetLedger };

/** What the recovery bought: a second judgement, or nothing worth replacing the first with. */
type Salvage =
  | { readonly kind: "cancelled"; readonly ledger: BudgetLedger }
  | { readonly kind: "done"; readonly ledger: BudgetLedger; readonly verdict: VerifyCallResult | null };

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * One run's log, with the three things the scheduler writes to it. A value per
 * run rather than a module-level cursor: two runs in one process must not share
 * a "current" anything.
 */
interface RunLog {
  append(draft: Omit<RunEventDraft, "at">): Result<RunEvent, AppError>;
  /** The ledger's spend, refolded from the log. */
  refold(ledger: BudgetLedger): BudgetLedger;
  degrade(payload: RunDegradedPayload): Result<null, AppError>;
  status(): RunStatus | null;
  judge(): RunStatus;
}

function openLog(runId: string, deps: PipelineDeps): RunLog {
  // Seeded from the log, not from zero: a resumed run replays the same budget
  // decisions and would otherwise try to write `run.degraded:0` a second time
  // and be refused by the idempotency key that protects the first one.
  let degrades = degradesIn(deps.runs, runId);

  const append: RunLog["append"] = (draft) =>
    deps.runs.appendEvent(runId, { ...draft, at: deps.clock.now() });

  return {
    append,

    refold: (ledger) => {
      const events = deps.runs.listEvents(runId);

      return events.ok ? { ...ledger, spentMicroUsd: usageOf(events.value).microUsd } : ledger;
    },

    degrade: (payload) => {
      const written = append({
        eventId: `${runId}:degraded:${String(degrades)}`,
        payload,
      });
      if (!written.ok) {
        return written;
      }

      degrades += 1;

      return ok(null);
    },

    status: () => {
      const snapshot = deps.runs.getRun(runId);

      return snapshot.ok ? snapshot.value.run.status : null;
    },

    judge: () => {
      const snapshot = deps.runs.getRun(runId);
      if (!snapshot.ok) {
        return "failed";
      }

      const events = deps.runs.listEvents(runId);

      return outcomeOf(snapshot.value.run, snapshot.value.steps, events.ok ? events.value : []);
    },
  };
}

/** How many degrades the log already carries: their ids are `…:degraded:<n>`. */
function degradesIn(runs: RunStore, runId: string): number {
  const events = runs.listEvents(runId);

  return events.ok ? events.value.filter((event) => event.payload.type === "run.degraded").length : 0;
}

async function drivePipeline(
  runId: string,
  deps: PipelineDeps,
): Promise<Result<PipelineOutcome, AppError>> {
  const policy = deps.retry ?? DEFAULT_RETRY;
  const estimates = deps.estimates ?? DEFAULT_ESTIMATES;
  const signal = deps.signal;

  const start = deps.runs.getRun(runId);
  if (!start.ok) {
    return start;
  }

  const { run } = start.value;
  if (isTerminalStatus(run.status)) {
    // A finished run is a fact; running it again is not "resuming", it is
    // rewriting history. #39 owns the resume that starts from where it stopped.
    const status = run.status;

    return ok({
      runId,
      status,
      rounds: 0,
      degraded: [],
      hasReport: status === "succeeded" || status === "degraded",
      metricsReported: start.value.metricsReported,
    });
  }

  const log = openLog(runId, deps);
  const degraded: DegradeReason[] = [];
  const state = { rounds: 0 };

  const record = (payload: RunDegradedPayload | null): Result<null, AppError> => {
    if (payload === null) {
      return ok(null);
    }

    const written = log.degrade(payload);
    if (!written.ok) {
      return written;
    }

    degraded.push(payload.reason);

    return ok(null);
  };

  const degradeWith = (reason: DegradeReason, atRound: number, detail: string): Result<null, AppError> =>
    record({ type: "run.degraded", reason, atRound, detail });

  /** Write the terminal status once, and report what the log then says the run is. */
  const finish = (forced: RunStatus | null, cause: AppError | null): Result<PipelineOutcome, AppError> => {
    const status = forced ?? log.judge();
    const metricsReported = reportLedger();
    const written = log.append({
      eventId: `${runId}:run:${status}`,
      payload: { type: "run.status", status },
    });

    // The terminal write can lose a race — a cancellation landed first, or the
    // run was already over. The log's own status wins (ADR-0012), and a cause
    // that was only the loser of that race is not the run's outcome either: a
    // verdict already exists, so the caller exits by it instead of by a conflict.
    const raced = !written.ok;
    const actual = raced ? (log.status() ?? status) : status;
    const outcome: PipelineOutcome = {
      runId,
      status: actual,
      rounds: state.rounds,
      degraded: [...degraded],
      hasReport: actual === "succeeded" || actual === "degraded",
      metricsReported,
    };

    return cause === null || (raced && isTerminalStatus(actual)) ? ok(outcome) : err(cause);
  };

  /**
   * The run's own numbers, written immediately before the status that ends it.
   *
   * A ledger that cannot be written does not un-end the run: the numbers are a
   * side channel, and a run that spent its money and produced a report must not
   * become a failure because a histogram would not store. The boolean is how the
   * caller learns it happened, instead of the log silently losing a fact.
   */
  const reportLedger = (): boolean => {
    if (deps.ledger === undefined) {
      return false;
    }

    const snapshot = deps.ledger.snapshot((deps.clock.now() - run.createdAt) / 1000);
    if (snapshot === null) {
      return false;
    }

    // The id is fixed, so a resumer that reaches the end again appends the same
    // fact rather than a second one; the fold refuses a second ledger outright.
    const written = log.append({
      eventId: `${runId}:metrics`,
      payload: { type: "run.metrics", counters: snapshot.counters, histograms: snapshot.histograms },
    });

    if (written.ok) {
      return true;
    }

    // A resumer that reaches the end a second time replays that id with numbers
    // read a moment later, and a changed payload is a conflict rather than the
    // same fact. The log still holds a ledger, so the honest answer is the one
    // the log gives — not "nothing was reported" while a reader sees it there.
    const read = deps.runs.getRun(runId);

    return read.ok && read.value.metricsReported;
  };

  /** A step or a store failed outright: stop, but leave a readable terminal state. */
  const fail = (cause: Result<unknown, AppError>): Result<PipelineOutcome, AppError> => {
    const error = cause.ok
      ? appError("E_INTERNAL", `run ${runId} reached its failure path carrying a success`)
      : cause.error;
    const stopped = aborted(signal) || error.code === "E_CANCELLED";

    // A cancel is a verdict, not a fault: the run is `cancelled`, and its exit
    // code comes from the status table (4), not from the error that ended the
    // work. Carrying the error out instead would make the caller print it as a
    // failure and give the same run two different answers.
    return stopped ? finish("cancelled", null) : finish("failed", error);
  };

  /** One step attempt, under a model slot when the step spends one. */
  const attempt = <T>(call: () => Promise<Result<T, AppError>>, spendsModel: boolean): Promise<Result<T, AppError>> =>
    spendsModel ? underSlot(deps.llmSlots, call, signal) : call();

  /**
   * One line per attempt, read back out of the log the runner just wrote.
   *
   * The fallback clock is only used when there is no `step.ended` to measure — a
   * store failure or a cancel — and even then the line still carries the code,
   * because "a failure says why" is the one field a reader may not be asked to
   * infer.
   */
  const logStep = <T extends StepCall>(
    seed: StepSummarySeed,
    answered: Result<T, AppError>,
    beganAt: number,
  ): void => {
    const logger = deps.logger;
    if (logger === undefined) {
      return;
    }

    // The line names its run itself, so a caller that hands in a bare logger gets
    // the same attribution the CLI's run-scoped child would give it.
    const runLogger = logger.child({ runId });

    const elapsed = Math.max(deps.clock.now() - beganAt, 0);
    const events = deps.runs.listEvents(runId);
    const recorded = events.ok ? events.value : [];

    if (!answered.ok) {
      // No step id came back, so there is no event to read: the attempt began and
      // the call did not return a step, which is one attempt by definition.
      runLogger.info(STEP_SUMMARY_MESSAGE, {
        ...seed,
        outcome: "failed",
        attempts: 1,
        ms: elapsed,
        microUsd: 0,
        code: answered.error.code,
      });

      return;
    }

    const { stepId } = answered.value;
    const summary = stepSummaryOf(recorded, stepId, seed, {
      attempts: answered.value.attempts,
      ms: elapsed,
      code: answered.value.code ?? undefined,
    });

    runLogger.child({ stepId }).info(STEP_SUMMARY_MESSAGE, { ...summary });
  };

  /** One attempt that is never retried (the gate judges, it does not try again). */
  const audited = async <T extends StepCall>(
    call: () => Promise<Result<T, AppError>>,
    seed: StepSummarySeed,
  ): Promise<Result<T, AppError>> => {
    const beganAt = deps.clock.now();
    const answered = await call();
    logStep(seed, answered, beganAt);

    return answered;
  };

  const retrying = async <T extends StepCall>(
    call: () => Promise<Result<T, AppError>>,
    seed: StepSummarySeed,
  ): Promise<Result<T, AppError>> => {
    let retried = 0;

    for (;;) {
      const beganAt = deps.clock.now();
      const attempted = await call();
      logStep(seed, attempted, beganAt);
      if (!attempted.ok) {
        return attempted;
      }

      const { outcome, code, stepId, attempts } = attempted.value;

      if (outcome !== "failed" || code === null) {
        return attempted;
      }

      const cls = retryClassOf(code);
      if (cls === null || retried >= retriesFor(policy, cls)) {
        return attempted;
      }

      // The provider's own wait, when it named one, is the floor the policy's
      // backoff is raised to — and past the ceiling there is no retry at all: the
      // failure stands, and the log records one attempt instead of a run that
      // slept a minute to fail twice.
      const delayMs = waitForRetry(policy, cls, retried, attempted.value.retryAfterMs ?? null);
      if (delayMs === null) {
        return attempted;
      }
      // Written before the wait, so a crash during backoff leaves a log that says
      // what was about to happen instead of one that looks abandoned.
      const written = log.append({
        eventId: stepRetriedEventId(runId, stepId, attempts + 1),
        payload: {
          type: "step.retried",
          stepId,
          attempt: attempts + 1,
          retryClass: cls,
          delayMs,
          cause: code,
        },
      });
      if (!written.ok) {
        return written;
      }

      if (delayMs > 0 && !(await deps.clock.sleep(delayMs, signal))) {
        return err(cancelledWhileWaiting());
      }

      retried += 1;
    }
  };

  if (run.status === "queued") {
    const started = log.append({
      eventId: `${runId}:run:running`,
      payload: { type: "run.status", status: "running" },
    });
    if (!started.ok) {
      return started;
    }
  }

  const opened = openBudget(run.constraints.budgetUsd);
  if (!opened.ok) {
    return fail(opened);
  }

  let ledger = opened.value;

  // ── plan ────────────────────────────────────────────────────────────────────
  const planned = await retrying(
    () => attempt(() => deps.steps.plan({ runId, question: run.question, signal }), true),
    { kind: "plan", round: null },
  );
  if (!planned.ok) {
    return fail(planned);
  }

  const plan = planned.value;
  const recorded = record(plan.degrade);
  if (!recorded.ok) {
    return recorded;
  }

  if (plan.outcome === "failed" || plan.outputHash === null) {
    // No queries means nothing to search and no thinner run worth finishing: the
    // plan step already degraded to the rewriter if it could.
    return finish("failed", null);
  }

  const upstreamHash = plan.outputHash;

  // Carved the moment the plan exists, so the rounds can never spend the report's
  // money (ADR-0013).
  ledger = carveReserve(log.refold(ledger), estimates.synthesis);

  // ── rounds ──────────────────────────────────────────────────────────────────
  let queries = [...plan.queries];

  // Corroboration is judged on everything the run has read, not on the round that
  // just ended: a run that reads three pages per round from five pages never needs
  // to satisfy the requirement inside one round.
  const read: DocumentedItem[] = [];

  /**
   * One round: the budget's two questions, the queries, and the retrieval.
   *
   * It answers what the caller needs to decide whether another round is worth
   * opening — the ledger after the round, the width it ended up searching, and
   * what it read — and never that decision itself, because whether to read again
   * is a fact about the run rather than about the round.
   */
  const roundOf = async (round: number, before: BudgetLedger): Promise<Result<RoundRun, AppError>> => {
    const mayOpen = decideBudget(before, { kind: "open_round", costMicroUsd: estimates.round });
    if (!mayOpen.ok) {
      return mayOpen;
    }

    if (mayOpen.value.kind === "stop") {
      const stopped = degradeWith(mayOpen.value.reason, round, "another round no longer fits in the budget");

      return stopped.ok ? ok({ kind: "stopped", ledger: before, queries, evidence: [] }) : stopped;
    }

    let ledger = before;
    let sent = [...queries];
    const queryCount = Math.max(sent.length, 1);
    const sending = decideBudget(ledger, {
      kind: "send_queries",
      costMicroUsd: estimates.query * queryCount,
      queryCount,
    });
    if (!sending.ok) {
      return sending;
    }

    if (sending.value.kind === "stop") {
      const stopped = degradeWith(sending.value.reason, round, "this round could not afford its queries");

      return stopped.ok ? ok({ kind: "stopped", ledger, queries: sent, evidence: [] }) : stopped;
    }

    if (sending.value.kind === "halve_queries") {
      const halved = degradeWith(
        sending.value.reason,
        round,
        `this round searches ${String(sending.value.queries)} of ${String(sent.length)} queries to stay inside the budget`,
      );
      if (!halved.ok) {
        return halved;
      }

      sent = sent.slice(0, sending.value.queries);
    }

    const retrieved = await retrying(
      () =>
        attempt(
          () => deps.steps.retrieve({ runId, round, queries: sent, upstreamHash, signal }),
          // A round fetches; it does not talk to the model, so it holds no model slot.
          false,
        ),
      { kind: "retrieve", round },
    );
    if (!retrieved.ok) {
      return retrieved;
    }

    // A round that ended because the run was cancelled did not fail: recording it
    // as `round_failed` would let a cancelled run keep opening rounds and claim
    // three failures nobody could have fixed.
    if (aborted(signal) || retrieved.value.code === "E_CANCELLED") {
      return ok({ kind: "cancelled", ledger, queries: sent, evidence: [] });
    }

    state.rounds = round;

    const roundNote = record(retrieved.value.degrade);
    if (!roundNote.ok) {
      return roundNote;
    }

    if (retrieved.value.outcome === "failed") {
      // One round failing is not the run failing (ADR-0012): what was already read
      // still stands, and the next round may do better.
      const noted = degradeWith(
        "round_failed",
        round,
        `round ${String(round)} failed (${retrieved.value.code ?? "unknown"}); continuing with the evidence already read`,
      );
      if (!noted.ok) {
        return noted;
      }
    }

    ledger = log.refold(ledger);

    return ok({ kind: "ran", ledger, queries: sent, evidence: evidenceOf(retrieved.value) });
  };

  /**
   * One pass at the report: write the draft, settle what it cost, judge it.
   *
   * A run walks this once, or twice when the first judgement refused too much of
   * the draft. The two passes differ only in which step and which evidence they
   * name, so the money and the ordering are written once — a second draft that
   * settled its own way would be a second budget.
   */
  const draftAndJudge = async (pass: number, before: BudgetLedger): Promise<Result<ReportPass, AppError>> => {
    let ledger = log.refold(before);
    // The rounds this pass covers: what the report's metadata says it rests on.
    const covered = Math.max(state.rounds, 1);

    // Whether the reserve can pay for a call is the ledger's question, not the
    // step's: a step that decided it would be a second budget. A `stop` here is not
    // a failure — it is the checklist draft ADR-0013 keeps for exactly this case.
    const payForReport = decideBudget(ledger, { kind: "synthesize", costMicroUsd: estimates.synthesis });
    if (!payForReport.ok) {
      return payForReport;
    }

    const synthesized = await retrying(
      () =>
        attempt(
          () =>
            deps.steps.synthesize({
              runId,
              round: covered,
              pass,
              outline: plan.outline,
              upstreamHash,
              affordable: payForReport.value.kind === "proceed",
              signal,
            }),
          true,
        ),
      { kind: "synthesize", round: covered },
    );
    if (!synthesized.ok) {
      return synthesized;
    }

    const reported = record(synthesized.value.degrade);
    if (!reported.ok) {
      return reported;
    }

    // The reserve is an estimate (ADR-0013). Settling it against what the report
    // actually cost is how an overrun becomes a recorded fact instead of a silently
    // negative balance: the difference comes out of the spendable side, and the log
    // says so.
    const afterReport = log.refold(ledger);
    const reportSpend = afterReport.spentMicroUsd - ledger.spentMicroUsd;
    const reserved = ledger.reserveMicroUsd;
    const settled = settleSynthesis(ledger, reportSpend);
    ledger = settled.ledger;

    if (settled.overrunMicroUsd > 0) {
      const noted = degradeWith(
        "budget_overrun",
        covered,
        `the report cost ${String(settled.overrunMicroUsd)} micro dollars more than the ${String(reserved)} it had reserved`,
      );
      if (!noted.ok) {
        return noted;
      }
    }

    if (!synthesized.value.hasReport || synthesized.value.outputHash === null) {
      // A draft that was not written is already a failed step in the log, and
      // `outcomeOf` reads that: there is nothing to gate.
      return ok({ kind: "no_draft", ledger });
    }

    // Captured here because the closure below is where the narrowing would be lost:
    // the gate is judged on the draft that was just written, not on a re-read.
    const draftHash = synthesized.value.outputHash;

    if (aborted(signal)) {
      // The operator asked the run to stop while the draft was being written. The
      // draft is history now, and history is not judged on the operator's behalf:
      // gating it would publish a report for a run the log calls cancelled, and
      // every reader that asks the log "does this run have a report?" would then
      // get one answer from the steps and another from the status (ADR-0016).
      return ok({ kind: "cancelled", ledger });
    }

    // ── the gate ────────────────────────────────────────────────────────────────
    // No model, no network, no money: the gate reads two local stores, so it holds
    // no slot and it cannot overrun a budget that was already settled above.
    const verified = await audited(
      () =>
        deps.steps.verify({
          runId,
          upstreamHash: draftHash,
          pass,
          round: covered,
        }),
      { kind: "support-gate", round: covered },
    );
    if (!verified.ok) {
      return verified;
    }

    const gated = record(verified.value.degrade);
    if (!gated.ok) {
      return gated;
    }

    return ok({ kind: "judged", ledger, verdict: verified.value });
  };

  /** What the run gave up when its report stays thinner than the gate allows. */
  const unrecovered = (atRound: number, why: string): Result<null, AppError> =>
    degradeWith(
      "unsupported_unrecovered",
      atRound,
      `${why}; the gate refused more than ${String(RECOVERY_REFUSAL_PERCENT)}% of what the draft asserted, so the report is thinner than the run's reading`,
    );

  /**
   * One more read and one more answer, for a report the gate refused too much of.
   *
   * **At most once, and it is a loss-limiter rather than a retry** (ADR-0022): a
   * second refusal is recorded as `unsupported_unrecovered` instead of buying a
   * third round, because a loop that reads until the model cites correctly would
   * spend the run's budget on the model's transcription.
   *
   * The round is opened only when the ledger can pay for it *and* for the answer
   * behind it. A round bought with the report's money would leave the run with
   * more evidence and nothing to say about it — the one thing the reserve exists
   * to prevent (ADR-0013).
   */
  const recoverFrom = async (at: BudgetLedger): Promise<Result<Salvage, AppError>> => {
    const round = state.rounds + 1;

    if (state.rounds >= run.constraints.maxRounds) {
      const noted = unrecovered(round, "the run has no round left to read again");

      return noted.ok ? ok({ kind: "done", ledger: at, verdict: null }) : noted;
    }

    if (spendableOf(at) < estimates.round + reserveFor(estimates.synthesis)) {
      const noted = unrecovered(round, "the budget cannot pay for another round and the answer behind it");

      return noted.ok ? ok({ kind: "done", ledger: at, verdict: null }) : noted;
    }

    const read = await roundOf(round, at);
    if (!read.ok) {
      return read;
    }

    let ledger = read.value.ledger;
    if (read.value.kind === "cancelled") {
      return ok({ kind: "cancelled", ledger });
    }

    if (read.value.kind === "stopped") {
      // The round's own degrade is already the budget's answer; the salvage failed
      // for the same reason, and a report is still owed.
      const noted = unrecovered(round, "the round the salvage needed did not fit the budget");

      return noted.ok ? ok({ kind: "done", ledger, verdict: null }) : noted;
    }

    // Carved again for the second answer: the first reserve was released when the
    // first draft settled, so this is the money the revision has to live in.
    ledger = carveReserve(log.refold(ledger), estimates.synthesis);

    const drafted = await draftAndJudge(2, ledger);
    if (!drafted.ok) {
      return drafted;
    }

    ledger = drafted.value.ledger;
    if (drafted.value.kind === "cancelled") {
      return ok({ kind: "cancelled", ledger });
    }

    if (drafted.value.kind === "no_draft") {
      const noted = unrecovered(round, "the second draft was not written");

      return noted.ok ? ok({ kind: "done", ledger, verdict: null }) : noted;
    }

    const revised = drafted.value.verdict;
    if (revised.stats !== null && overRefused(revised.stats)) {
      const noted = unrecovered(
        round,
        `the second judgement refused ${String(revised.stats.unsupportedTotal)} of ${String(
          revised.stats.claimsTotal + revised.stats.unsupportedTotal,
        )} claims`,
      );
      if (!noted.ok) {
        return noted;
      }
    }

    // A revision that published nothing is not a second opinion to publish: the
    // report the run already has stands, and the log says the salvage failed.
    return ok({ kind: "done", ledger, verdict: revised.hasReport ? revised : null });
  };

  for (let round = 1; round <= run.constraints.maxRounds; round += 1) {
    // A cancel that landed during the step before this one ends the run here,
    // before a round is opened: a cancelled run does not start new work.
    if (aborted(signal)) {
      return finish("cancelled", null);
    }

    const ran = await roundOf(round, ledger);
    if (!ran.ok) {
      return fail(ran);
    }

    ledger = ran.value.ledger;
    queries = [...ran.value.queries];

    if (ran.value.kind === "cancelled") {
      return finish("cancelled", null);
    }

    if (ran.value.kind === "stopped") {
      break;
    }

    read.push(...ran.value.evidence);

    // Budget first, then corroboration — the fixed order of ADR-0009/0013. A run
    // that cannot afford another round says so, and only then asks whether it
    // needed one.
    const another = decideBudget(ledger, { kind: "open_round", costMicroUsd: estimates.round });
    if (!another.ok) {
      return fail(another);
    }

    if (another.value.kind === "stop") {
      const stopped = degradeWith(another.value.reason, round, "the budget does not stretch to another round");
      if (!stopped.ok) {
        return stopped;
      }

      break;
    }

    if (corroborationOf(read, deps.corroboration).met) {
      break;
    }
  }

  // ── the report ──────────────────────────────────────────────────────────────
  const first = await draftAndJudge(1, ledger);
  if (!first.ok) {
    return fail(first);
  }

  ledger = first.value.ledger;

  if (first.value.kind === "cancelled") {
    return finish("cancelled", null);
  }

  if (first.value.kind === "no_draft") {
    return aborted(signal) ? finish("cancelled", null) : finish(null, null);
  }

  let judged = first.value.verdict;

  // ── the recovery ────────────────────────────────────────────────────────────
  // A gate that refused more than 30% of the draft has published a report thinner
  // than the run's own reading. One more round and one more judgement is the
  // remedy, and a judgement with no numbers (a store that could not answer) is not
  // a refusal rate at all — it is already a failure.
  if (judged.stats !== null && overRefused(judged.stats)) {
    const salvaged = await recoverFrom(ledger);
    if (!salvaged.ok) {
      return fail(salvaged);
    }

    ledger = salvaged.value.ledger;
    if (salvaged.value.kind === "cancelled") {
      return finish("cancelled", null);
    }

    if (salvaged.value.verdict !== null) {
      judged = salvaged.value.verdict;
    }
  }

  if (!judged.hasReport) {
    // The gate refused every claim: there is no deliverable. The code is the gate's
    // own — it decided why nothing survived, and a scheduler that renamed it would
    // be a second judge (ADR-0012). Written through `fail` so the terminal status is
    // in the log before the caller sees the code.
    const { code, stepId } = judged;

    return fail(
      err(
        code === null
          ? appError("E_INTERNAL", `run ${runId}: the gate published no report and named no reason`, {
              runId,
              stepId,
            })
          : appError(code, `run ${runId} has no report: the gate published none`, { runId, stepId }),
      ),
    );
  }

  // The status is not read off the step here: `outcomeOf` is the one judge, and it
  // reads the log the steps just wrote — except for a cancel that landed while the
  // gate was judging. That call has already returned, so it could not see the
  // cancel; the operator asked for the run to stop, and a verdict outranks the
  // report it published a moment later (ADR-0016). The artifact stays in the log
  // as history: nobody rewrites what was written, they only stop calling it the
  // run's deliverable.
  return aborted(signal) ? finish("cancelled", null) : finish(null, null);
}

/**
 * A model call under its slot, released however the call ends. The wait for the
 * slot is cancellable, which is what keeps a queued call from outliving the run
 * that asked for it.
 */
async function underSlot<T>(
  slots: Semaphore,
  work: () => Promise<Result<T, AppError>>,
  signal: AbortSignal | undefined,
): Promise<Result<T, AppError>> {
  const held = await slots.acquire(signal);
  if (!held.ok) {
    return held;
  }

  try {
    return await work();
  } finally {
    held.value();
  }
}

function evidenceOf(result: RetrieveCallResult): readonly DocumentedItem[] {
  return result.outcome === "failed" ? [] : result.evidence;
}

/**
 * The run, under a span when one is configured.
 *
 * The wrapper adds nothing to the schedule: `drivePipeline` is the same function
 * it always was, and the span exists so the steps inside it have a parent to hang
 * from. The description carries the status the log settled on, which is the only
 * fact about a run a trace is allowed to state twice (ADR-0012 is still the judge).
 */
export async function runPipeline(
  runId: string,
  deps: PipelineDeps,
): Promise<Result<PipelineOutcome, AppError>> {
  const telemetry = deps.telemetry;
  if (telemetry === undefined) {
    return drivePipeline(runId, deps);
  }

  return telemetry.withRun(
    { runId },
    () => drivePipeline(runId, deps),
    (outcome) => (outcome.ok ? { outcome: outcome.value.status } : { code: outcome.error.code }),
  );
}
