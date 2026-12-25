import type { AppError } from "./errors.js";

/**
 * `Retry-After`, read the one way this run is willing to trust it.
 *
 * A provider sends this header when it wants to be left alone: a 429 with
 * `Retry-After: 30` is the engine saying "come back in half a minute", and a run
 * that comes back in 500 ms is the run that gets its key revoked. So the value is
 * read, bounded, and handed to the scheduler rather than obeyed here — how long to
 * actually wait is a decision about the run, not about the header.
 *
 * Only delta-seconds is read. The header's other legal form is an HTTP date, and
 * honouring that one would mean trusting the server's clock to agree with ours; a
 * provider that says "tomorrow" is telling the run to stop asking, and the run has
 * its own vocabulary for that (`E_SEARCH_QUOTA`). Fractional, negative and
 * hexadecimal values are not the grammar either, so they are refused instead of
 * rounded — a header nobody can parse is a header nobody should obey.
 *
 * The minute is a ceiling, not a policy: a number that large is already past any
 * wait this run will accept, and clamping it keeps the value out of the arithmetic
 * (a provider cannot make the run sleep for a day by sending `Retry-After: 86400`).
 */

/** The longest wait a header may name. Past this, every wait is "too long" anyway. */
export const RETRY_AFTER_MAX_SECONDS = 60;

/** Where a parsed value lives on an `AppError`, so the scheduler can find it again. */
export const RETRY_AFTER_DETAIL = "retryAfterMs";

/** Whole seconds only: the header's delta-seconds form, and nothing else. */
const WHOLE_SECONDS = /^\d+$/u;

/**
 * The wait a header asks for, in milliseconds, or `null` when it asked for nothing
 * this run can read.
 */
export function parseRetryAfterMs(raw: string | undefined): number | null {
  if (raw === undefined) {
    return null;
  }

  const trimmed = raw.trim();

  if (!WHOLE_SECONDS.test(trimmed)) {
    return null;
  }

  const seconds = Number(trimmed);

  if (!Number.isSafeInteger(seconds)) {
    return null;
  }

  return Math.min(seconds, RETRY_AFTER_MAX_SECONDS) * 1_000;
}

/**
 * The wait an error carries, if an adapter put one there.
 *
 * Adapters are the only layer that sees a provider's headers, so they are the only
 * layer that can answer this; everything above reads the answer off the failure
 * rather than re-parsing a header it never saw.
 */
export function retryAfterOf(error: AppError): number | null {
  const declared = error.details?.[RETRY_AFTER_DETAIL];

  if (declared === undefined) {
    return null;
  }

  // The detail is already milliseconds — the adapter parsed a header, it did not
  // forward one — so it is read as a number and bounded again, because a detail
  // set by anything else should not be able to make the run sleep for a day.
  const ms = Number(declared);

  if (!Number.isFinite(ms) || ms < 0) {
    return null;
  }

  return Math.min(ms, RETRY_AFTER_MAX_SECONDS * 1_000);
}
