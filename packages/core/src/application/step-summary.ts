import type { AppErrorCode } from "../domain/errors.js";
import type { StepKind } from "../domain/run.js";
import type { RunEvent, StepEndedPayload, StepOutcome } from "../domain/run-event.js";

/**
 * The one line a step leaves in the log, read out of the log itself.
 *
 * The point of reading the events rather than timing the call is agreement: the
 * `ms` here is the distance between the attempt's own `step.status: running` and
 * its `step.ended`, and the `microUsd` is the usage that same event carries, so a
 * log line can never say 1.2s while the log says 0.8s. One clock, one price list,
 * two readers.
 *
 * `step.summary` is a *reading* of the log, not a second account of it: nothing
 * folds it, no total is derived from it, and losing the line loses nothing but
 * the grep. That is what lets it be written from the scheduler's seam — the one
 * place both the CLI and the API drive a run through.
 */

export const STEP_SUMMARY_MESSAGE = "step.summary";

/** The two facts only the scheduler knows: which kind of step, and which round. */
export interface StepSummarySeed {
  readonly kind: StepKind;
  readonly round: number | null;
}

/** The fields the line carries, fixed: a reader can depend on every one of them. */
export interface StepSummary {
  readonly kind: StepKind;
  readonly round: number | null;
  readonly outcome: StepOutcome;
  readonly attempts: number;
  readonly ms: number;
  readonly microUsd: number;
  /** Present exactly when the attempt failed. */
  readonly code?: AppErrorCode;
  /** Present when the step said what it did not do. */
  readonly detail?: string;
}

export interface StepSummaryFallback {
  readonly attempts: number;
  /** Used when the log has no `step.ended` to measure; the wall clock is a last resort. */
  readonly ms: number;
  readonly code?: AppErrorCode | undefined;
}

/**
 * Where the step went, with the address taken out.
 *
 * A step's `detail` is written for a reader who is debugging the run, so it may
 * name the page it could not read — and a summary line is the one place a URL or a
 * path would ride out of the log into a terminal and a screenshot. The scheme and
 * the drive letter go; the sentence around them stays, because "the page was
 * blocked" is the fact worth keeping.
 */
const LOCATIONS = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s,;")]+/gi,
  /\b[A-Za-z]:\\[^\s,;")]+/g,
  /(?:^|(?<=[\s("'=]))\/(?:[^\s"'/]+\/)+[^\s"',;)]*/g,
] as const;

export function maskedLocations(text: string): string {
  let safe = text;
  for (const pattern of LOCATIONS) {
    safe = safe.replace(pattern, "***");
  }

  return safe;
}

function endedIndexOf(events: readonly RunEvent[], stepId: string): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]?.payload;
    if (payload?.type === "step.ended" && payload.stepId === stepId) {
      return index;
    }
  }

  return -1;
}

/**
 * When this attempt started, as the log recorded it: its own `running`, else the
 * step's creation. The search stops at the previous attempt's end, so two
 * attempts of one step cannot borrow each other's start.
 */
function startedAtOf(events: readonly RunEvent[], endedIndex: number, stepId: string): number | undefined {
  for (let index = endedIndex - 1; index >= 0; index -= 1) {
    const event = events[index];
    const payload = event?.payload;
    if (event === undefined || payload === undefined) {
      continue;
    }
    if (payload.type === "step.status" && payload.stepId === stepId && payload.status === "running") {
      return event.at;
    }
    if (payload.type === "step.created" && payload.step.id === stepId) {
      return event.at;
    }
    if (payload.type === "step.ended" && payload.stepId === stepId) {
      return undefined;
    }
  }

  return undefined;
}

/**
 * The attempt count the log proves for this step, even when its end is missing: a
 * `step.status` or the step's creation already says which attempt was running. The
 * fallback's own number is only used when the log knows nothing about the step.
 */
function attemptsOf(events: readonly RunEvent[], stepId: string): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]?.payload;
    if (payload === undefined) {
      continue;
    }
    if (payload.type === "step.status" && payload.stepId === stepId) {
      return payload.attempts;
    }
    if (payload.type === "step.created" && payload.step.id === stepId) {
      return payload.step.attempts;
    }
  }

  return undefined;
}

export function stepSummaryOf(
  events: readonly RunEvent[],
  stepId: string,
  seed: StepSummarySeed,
  fallback: StepSummaryFallback,
): StepSummary {
  const endedIndex = endedIndexOf(events, stepId);
  if (endedIndex === -1) {
    // The attempt ended without recording a `step.ended` (a store failure, a
    // cancel before the runner wrote anything): the line still says it failed and
    // still carries the code, and says so with the fallback's clock.
    return {
      ...seed,
      outcome: "failed",
      attempts: attemptsOf(events, stepId) ?? Math.max(fallback.attempts, 1),
      ms: fallback.ms,
      microUsd: 0,
      ...(fallback.code === undefined ? {} : { code: fallback.code }),
    };
  }

  const event = events[endedIndex];
  const payload = event?.payload as StepEndedPayload | undefined;
  if (event === undefined || payload === undefined) {
    return { ...seed, outcome: "failed", attempts: fallback.attempts, ms: fallback.ms, microUsd: 0 };
  }

  const startedAt = startedAtOf(events, endedIndex, stepId);
  const ms = startedAt === undefined ? fallback.ms : Math.max(event.at - startedAt, 0);

  return {
    ...seed,
    outcome: payload.outcome,
    attempts: payload.attempts,
    ms,
    microUsd: payload.usage?.microUsd ?? 0,
    ...(payload.code === undefined ? {} : { code: payload.code }),
    ...(payload.detail === undefined ? {} : { detail: maskedLocations(payload.detail) }),
  };
}
