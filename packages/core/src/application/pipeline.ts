import { carveReserve, decideBudget, openBudget, settleSynthesis } from "../domain/budget.js";
import type { BudgetLedger } from "../domain/budget.js";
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
import type { RunStore } from "../ports/run-store.js";

import type { PipelineSteps, RetrieveCallResult, StepCall } from "./pipeline-steps.js";
import { cancelledWhileWaiting, delayFor, retriesFor, retryClassOf } from "./retry.js";
import { DEFAULT_RETRY } from "./retry.js";
import type { RetryPolicy } from "./retry.js";
import { usageOf } from "./run-usage.js";
import type { Semaphore } from "./semaphore.js";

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
  /** The run was asked to stop: steps see it, waits honour it, the status says so. */
  readonly signal?: AbortSignal | undefined;
}

export interface PipelineOutcome {
  readonly runId: string;
  readonly status: RunStatus;
  /** How many rounds actually ran. */
  readonly rounds: number;
  readonly degraded: readonly DegradeReason[];
  readonly hasReport: boolean;
}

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

export async function runPipeline(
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

    return ok({ runId, status, rounds: 0, degraded: [], hasReport: status === "succeeded" || status === "degraded" });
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
    };

    return cause === null || (raced && isTerminalStatus(actual)) ? ok(outcome) : err(cause);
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

  const retrying = async <T extends StepCall>(
    call: () => Promise<Result<T, AppError>>,
  ): Promise<Result<T, AppError>> => {
    let retried = 0;

    for (;;) {
      const attempted = await call();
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

      const delayMs = delayFor(policy, cls, retried);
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
  const planned = await retrying(() =>
    attempt(() => deps.steps.plan({ runId, question: run.question, signal }), true),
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

  for (let round = 1; round <= run.constraints.maxRounds; round += 1) {
    // A cancel that landed during the step before this one ends the run here,
    // before a round is opened: a cancelled run does not start new work.
    if (aborted(signal)) {
      return finish("cancelled", null);
    }

    const mayOpen = decideBudget(ledger, { kind: "open_round", costMicroUsd: estimates.round });
    if (!mayOpen.ok) {
      return fail(mayOpen);
    }

    if (mayOpen.value.kind === "stop") {
      const stopped = degradeWith(mayOpen.value.reason, round, "another round no longer fits in the budget");
      if (!stopped.ok) {
        return stopped;
      }

      break;
    }

    const queryCount = Math.max(queries.length, 1);
    const sending = decideBudget(ledger, {
      kind: "send_queries",
      costMicroUsd: estimates.query * queryCount,
      queryCount,
    });
    if (!sending.ok) {
      return fail(sending);
    }

    if (sending.value.kind === "stop") {
      const stopped = degradeWith(sending.value.reason, round, "this round could not afford its queries");
      if (!stopped.ok) {
        return stopped;
      }

      break;
    }

    if (sending.value.kind === "halve_queries") {
      const halved = degradeWith(
        sending.value.reason,
        round,
        `this round searches ${String(sending.value.queries)} of ${String(queries.length)} queries to stay inside the budget`,
      );
      if (!halved.ok) {
        return halved;
      }

      queries = queries.slice(0, sending.value.queries);
    }

    const retrieved = await retrying(() =>
      attempt(
        () => deps.steps.retrieve({ runId, round, queries, upstreamHash, signal }),
        // A round fetches; it does not talk to the model, so it holds no model slot.
        false,
      ),
    );
    if (!retrieved.ok) {
      return fail(retrieved);
    }

    // A round that ended because the run was cancelled did not fail: recording it
    // as `round_failed` would let a cancelled run keep opening rounds and claim
    // three failures nobody could have fixed.
    if (aborted(signal) || retrieved.value.code === "E_CANCELLED") {
      return finish("cancelled", null);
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
    read.push(...evidenceOf(retrieved.value));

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
  ledger = log.refold(ledger);

  // Whether the reserve can pay for a call is the ledger's question, not the
  // step's: a step that decided it would be a second budget. A `stop` here is not
  // a failure — it is the checklist draft ADR-0013 keeps for exactly this case.
  const payForReport = decideBudget(ledger, { kind: "synthesize", costMicroUsd: estimates.synthesis });
  if (!payForReport.ok) {
    return fail(payForReport);
  }

  const synthesized = await retrying(() =>
    attempt(
      () =>
        deps.steps.synthesize({
          runId,
          round: Math.max(state.rounds, 1),
          outline: plan.outline,
          upstreamHash,
          affordable: payForReport.value.kind === "proceed",
          signal,
        }),
      true,
    ),
  );
  if (!synthesized.ok) {
    return fail(synthesized);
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
      Math.max(state.rounds, 1),
      `the report cost ${String(settled.overrunMicroUsd)} micro dollars more than the ${String(reserved)} it had reserved`,
    );
    if (!noted.ok) {
      return noted;
    }
  }

  if (!synthesized.value.hasReport || synthesized.value.outputHash === null) {
    // A draft that was not written is already a failed step in the log, and
    // `outcomeOf` reads that: there is nothing to gate.
    return aborted(signal) ? finish("cancelled", null) : finish(null, null);
  }

  if (aborted(signal)) {
    // The operator asked the run to stop while the draft was being written. The
    // draft is history now, and history is not judged on the operator's behalf:
    // gating it would publish a report for a run the log calls cancelled, and
    // every reader that asks the log "does this run have a report?" would then
    // get one answer from the steps and another from the status (ADR-0016).
    return finish("cancelled", null);
  }

  // ── the gate ────────────────────────────────────────────────────────────────
  // No model, no network, no money: the gate reads two local stores, so it holds
  // no slot and it cannot overrun a budget that was already settled above.
  const verified = await deps.steps.verify({ runId, upstreamHash: synthesized.value.outputHash });
  if (!verified.ok) {
    return fail(verified);
  }

  const gated = record(verified.value.degrade);
  if (!gated.ok) {
    return gated;
  }

  if (!verified.value.hasReport) {
    // The gate refused every claim: there is no deliverable. The code is the gate's
    // own — it decided why nothing survived, and a scheduler that renamed it would
    // be a second judge (ADR-0012). Written through `fail` so the terminal status is
    // in the log before the caller sees the code.
    const { code, stepId } = verified.value;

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
