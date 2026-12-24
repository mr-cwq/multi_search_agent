import { UNSUPPORTED_REASONS } from "../domain/claim.js";
import type { ClaimDecision, ReportStats } from "../domain/claim.js";
import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { METRIC_NAMES } from "../domain/metric-inventory.js";
import type { MetricName } from "../domain/metric-inventory.js";
import type { CounterSample, MetricLabels, MetricsSnapshot } from "../domain/metrics.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { RunEvent, RunSnapshot } from "../domain/run-event.js";
import type { StepKind } from "../domain/run.js";
import type { TokenDirection } from "../domain/usage.js";

/**
 * What one Run contributes to a scrape, derived from its log.
 *
 * The division ADR-0023 draws is the whole design here: a count without a
 * dimension is re-read from the events, and a number with one — how long the Run
 * took — can only come from the process that ran it, which is why the Run wrote
 * its own ledger into the log before it ended. So every family below is either
 * counted from an event or copied out of a `run.metrics`, and none is accumulated
 * in a process that happens to be alive.
 *
 * Labels only ever take values the domain exports. `step.ended` carries a step id
 * rather than a kind, so the kind is looked up in the run's own steps: a kind
 * guessed from the id would put data in a label, and a missing step is a log the
 * fold would have refused, so it is an internal error rather than a new series.
 */

/** The two integers a claim's fate adds up to, filled by the gate's own decision. */
const SUPPORTED = "supported" satisfies ClaimDecision;
const UNSUPPORTED = "unsupported" satisfies ClaimDecision;

/** The two directions a token count is spent in, as the domain spells them. */
const INPUT = "input" satisfies TokenDirection;
const OUTPUT = "output" satisfies TokenDirection;

export interface RunContribution {
  /** Counter increments, one entry per counted fact; the registry adds them up. */
  readonly counters: readonly CounterSample[];
  /** The Run's own ledger, when its log carries one; `null` when it never wrote one. */
  readonly snapshot: MetricsSnapshot | null;
}

/** What one step kind spent across a run's attempts, in the units the log carries. */
interface UsageTotal {
  inputTokens: number;
  outputTokens: number;
  microUsd: number;
}

function count(
  counters: CounterSample[],
  family: MetricName,
  labels: MetricLabels,
  value: number,
): void {
  counters.push({ family, labels, value });
}

/**
 * One Run's log, as counter increments and (possibly) a ledger.
 *
 * `stats` is taken from the *last* `step.ended` that carried one rather than from
 * every such event: a Run publishes one report, and a gate that ran twice — a
 * reopen, an unpromising draft answered again — judged the same claims twice. The
 * last judgement is the one the report carries, so adding both would count one
 * report's claims twice and make the scrape disagree with the artifact the run
 * shipped (ADR-0021 keeps the two equal on purpose).
 *
 * `run_total{status}` is one increment per Run, not one per transition: the
 * counter answers "how many runs reached this status", which is the question a
 * dashboard asks, and the transitions live in the log for anyone who wants them.
 */
export function contributeRun(
  run: RunSnapshot,
  events: readonly RunEvent[],
): Result<RunContribution, AppError> {
  const counters: CounterSample[] = [];
  const kindOf = new Map<string, StepKind>();
  for (const step of run.steps) {
    kindOf.set(step.id, step.kind);
  }
  const usage = new Map<StepKind, UsageTotal>();

  count(counters, METRIC_NAMES.runTotal, { status: run.run.status }, 1);

  let stats: ReportStats | null = null;
  let ledger: MetricsSnapshot | null = null;

  for (const event of events) {
    const payload = event.payload;

    switch (payload.type) {
      case "step.ended": {
        const kind = kindOf.get(payload.stepId);
        if (kind === undefined) {
          return err(
            appError(
              "E_INTERNAL",
              `run ${run.run.id} ended step ${payload.stepId}, which its projection does not hold`,
              { runId: run.run.id, stepId: payload.stepId },
            ),
          );
        }

        count(counters, METRIC_NAMES.stepTotal, { kind, outcome: payload.outcome }, 1);

        if (payload.usage !== undefined) {
          const total = usage.get(kind) ?? { inputTokens: 0, outputTokens: 0, microUsd: 0 };
          total.inputTokens += payload.usage.inputTokens;
          total.outputTokens += payload.usage.outputTokens;
          total.microUsd += payload.usage.microUsd;
          usage.set(kind, total);
        }

        if (payload.stats !== undefined) {
          stats = payload.stats;
        }
        break;
      }

      case "step.retried":
        count(counters, METRIC_NAMES.stepRetryTotal, { retry_class: payload.retryClass }, 1);
        break;

      case "step.reopened":
        count(counters, METRIC_NAMES.stepReopenTotal, { cause: payload.cause }, 1);
        break;

      case "run.degraded":
        count(counters, METRIC_NAMES.runDegradedTotal, { reason: payload.reason }, 1);
        break;

      case "run.metrics":
        // At most one per Run by contract; a second would have been a conflict.
        ledger = { counters: payload.counters, histograms: payload.histograms };
        break;

      default:
        break;
    }
  }

  if (stats !== null) {
    contributeStats(counters, stats);
  }

  if (usage.size > 0) {
    contributeUsage(counters, usage);
  }

  return ok({ counters, snapshot: ledger });
}

/**
 * What the run's model calls cost, added up from the events that paid for them.
 *
 * Only kinds that actually spent something get a series: unlike a refusal reason,
 * which is a slot the report always has, "this run never called a model" is not a
 * zero worth publishing — a scrape that carried `msa_tokens_total=0` for a fixture
 * run would read as a model that answered for free.
 */
function contributeUsage(counters: CounterSample[], totals: ReadonlyMap<StepKind, UsageTotal>): void {
  let microUsd = 0;

  for (const [kind, total] of totals) {
    count(
      counters,
      METRIC_NAMES.tokensTotal,
      { kind, direction: INPUT satisfies TokenDirection },
      total.inputTokens,
    );
    count(
      counters,
      METRIC_NAMES.tokensTotal,
      { kind, direction: OUTPUT satisfies TokenDirection },
      total.outputTokens,
    );

    microUsd += total.microUsd;
  }

  count(counters, METRIC_NAMES.costMicroUsdTotal, {}, microUsd);
}

/**
 * The gate's numbers, as families a scrape can add up.
 *
 * At least one sample per label value is emitted even when the count is zero: a
 * dashboard that gains and loses a series between scrapes cannot tell "none this
 * time" from "the build stopped publishing it", and the report already keeps all
 * four refusal reasons present for the same reason.
 */
function contributeStats(counters: CounterSample[], stats: ReportStats): void {
  count(counters, METRIC_NAMES.claimTotal, { decision: SUPPORTED }, stats.claimsTotal);
  count(counters, METRIC_NAMES.claimTotal, { decision: UNSUPPORTED }, stats.unsupportedTotal);

  for (const reason of UNSUPPORTED_REASONS) {
    count(counters, METRIC_NAMES.claimUnsupportedTotal, { reason }, stats.byReason[reason]);
  }

  count(counters, METRIC_NAMES.citationOfferedTotal, {}, stats.citationOffered);
  count(counters, METRIC_NAMES.citationResolvedTotal, {}, stats.citationResolved);
}
