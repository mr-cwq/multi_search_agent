import { categoryOf } from "../contracts/errors.js";
import { appError } from "../domain/errors.js";
import type { AppError, AppErrorCode } from "../domain/errors.js";
import type { RetryClass } from "../domain/run-event.js";

/**
 * Which failures are attempted again, and how long the run waits first
 * (ADR-0007's retry classes, decided by the scheduler).
 *
 * Three answers, and the shape of the policy is the argument:
 *
 * - **transport** — a rate limit, a timeout, a 5xx, a busy store. The world
 *   hiccuped; the same call may well work. Twice, with an exponential wait, so
 *   a provider that is genuinely down costs three attempts and one and a half
 *   seconds instead of a run.
 * - **semantic** — the model answered, and the answer was not usable. Retried
 *   *once*, immediately: a second identical request rarely helps, and the one
 *   repair that does help is the caller quoting the rejection back (which
 *   `planResearch` and synthesis each do in their own conversation).
 * - **everything else** — policy, budget, cancellation, input, conflict. These
 *   are decisions, not accidents. Retrying them spends money to be told the same
 *   thing again, and a retried cancellation would outlive the request that
 *   cancelled it.
 */

export interface TransportRetry {
  /** Extra attempts after the first. */
  readonly retries: number;
  /** The wait before each: `backoffMs[0]`, `backoffMs[1]`, … The last one repeats. */
  readonly backoffMs: readonly number[];
}

export interface RetryPolicy {
  readonly transport: TransportRetry;
  readonly semantic: { readonly retries: number };
}

export const DEFAULT_RETRY: RetryPolicy = {
  transport: { retries: 2, backoffMs: [500, 1000] },
  semantic: { retries: 1 },
};

/** `transport` or `semantic` — or `null` for a failure that is not retried at all. */
export function retryClassOf(code: AppErrorCode): RetryClass | null {
  const category = categoryOf(code);

  if (category === "transport") {
    return "transport";
  }

  if (category === "semantic") {
    return "semantic";
  }

  return null;
}

export function retriesFor(policy: RetryPolicy, cls: RetryClass): number {
  return cls === "transport" ? policy.transport.retries : policy.semantic.retries;
}

/**
 * How long before attempt `retryIndex + 1` (0-based: the wait before the first
 * retry). Exponential for transport, nothing for semantic — a repair is a fresh
 * question, not a cooled-down socket.
 */
export function delayFor(policy: RetryPolicy, cls: RetryClass, retryIndex: number): number {
  if (cls === "semantic") {
    return 0;
  }

  const waits = policy.transport.backoffMs;

  if (waits.length === 0) {
    return 0;
  }

  return waits[Math.min(retryIndex, waits.length - 1)] ?? 0;
}

/**
 * The longest wait this run will accept from a provider's `Retry-After`.
 *
 * Five seconds is the whole point of the header and the whole reason it needs a
 * ceiling: a 429 that says "in two seconds" is worth honouring, and one that says
 * "in an hour" is not a wait this run can pay — it is the provider declining for
 * the rest of the run. Past this the retry is given up and the original failure
 * stands, so the log records one timeout instead of a run that slept for a minute
 * and still failed.
 */
export const RETRY_AFTER_CEILING_MS = 5_000;

/**
 * How long before the next attempt, or `null` when the wait is too long to take.
 *
 * Three inputs, one rule: the policy's own backoff is the floor, the provider's
 * header may raise it, and the ceiling may cancel the attempt. A `null` here is
 * not an error — it is the scheduler's answer "do not wait, hold the failure",
 * which is why the caller stops retrying instead of sleeping and failing twice.
 */
export function waitForRetry(
  policy: RetryPolicy,
  cls: RetryClass,
  retryIndex: number,
  retryAfterMs: number | null,
): number | null {
  const backoff = delayFor(policy, cls, retryIndex);

  if (retryAfterMs === null) {
    return backoff;
  }

  const wanted = Math.max(backoff, retryAfterMs);

  return wanted > RETRY_AFTER_CEILING_MS ? null : wanted;
}

/** The failure a retry was interrupted by: waiting is over because the run is. */
export function cancelledWhileWaiting(): AppError {
  return appError("E_CANCELLED", "the run was cancelled while waiting to retry", {
    reason: "cancelled_before_retry",
  });
}
