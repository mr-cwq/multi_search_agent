import type { AppError, AppErrorCode } from "./errors.js";

/**
 * Why a fetch did not produce a Document, and which of those reasons are worth
 * recording as a `Fetch Skip`.
 *
 * This list is the vocabulary the skip ledger is written in, so it is
 * append-only: a new reason is a new member, an existing one never changes
 * meaning. `contracts` and the eval cassettes read these strings, and a reason
 * that changes spelling makes old runs unreadable.
 */
export const FETCH_REASONS = [
  // Refused before a socket was opened.
  "bad_scheme",
  "bad_port",
  "credentials",
  "private_address",
  "metadata_address",
  "unresolvable",
  "rebinding",
  "redirect_limit",
  // Refused while reading.
  "unsupported_type",
  "too_large",
  "http_error",
  "timeout",
  "transport_error",
  // Not the URL's fault: the caller stopped asking.
  "cancelled",
  // Politeness: the host's robots.txt says no, or says nothing we can read and
  // this run does not go where it cannot ask. S1-06.
  "robots_disallowed",
  "robots_unavailable",
  // The page arrived and had nothing to quote: no prose, or mojibake. S1-09.
  "no_article",
  // Selection: the URL ranked, but past the number of pages this run fetches. S1-10.
  "over_budget",
  // The page was read and is the same article as one already kept under another
  // URL. S1-11.
  "near_duplicate",
  // The recording has no page for this URL, so the replay had nothing to read.
  // Only a cassette can produce this: a live run either gets bytes or an error
  // from the origin. S1-12.
  "cassette_miss",
] as const;

export type FetchReason = (typeof FETCH_REASONS)[number];

/** Everything a skip can be recorded as; a cancellation ends the run, so it is not one. */
export type FetchSkipReason = Exclude<FetchReason, "cancelled">;

export interface FetchSkip {
  readonly reason: FetchSkipReason;
  readonly url: string;
  readonly detail: string;
}

export function isFetchSkipReason(value: string): value is FetchSkipReason {
  return value !== "cancelled" && (FETCH_REASONS as readonly string[]).includes(value);
}

/** The codes a skip can come from. Anything else aborts the work instead. */
const SKIP_CODES: readonly AppErrorCode[] = [
  "E_FETCH_BLOCKED",
  "E_FETCH_TOO_LARGE",
  "E_FETCH_TIMEOUT",
  "E_FETCH_FAILED",
];

/**
 * The one reason a code can only mean, used when the error carries none.
 * `E_FETCH_BLOCKED` is deliberately absent: it covers eight different refusals,
 * so a block without a reason says nothing we can record.
 */
function reasonForCode(code: AppErrorCode): FetchSkipReason | null {
  switch (code) {
    case "E_FETCH_TOO_LARGE":
      return "too_large";
    case "E_FETCH_TIMEOUT":
      return "timeout";
    case "E_FETCH_FAILED":
      return "transport_error";
    default:
      return null;
  }
}

/**
 * The skip to record for a failed fetch, or null when the failure is not one —
 * a bug, a budget stop, or a cancellation is the run's business, not this
 * URL's.
 */
export function fetchSkipOf(error: AppError): FetchSkip | null {
  if (!SKIP_CODES.includes(error.code)) {
    return null;
  }

  const declared = error.details?.["reason"];
  const reason =
    declared !== undefined && isFetchSkipReason(declared) ? declared : reasonForCode(error.code);

  if (reason === null) {
    return null;
  }

  return { reason, url: error.details?.["target"] ?? "", detail: error.message };
}
