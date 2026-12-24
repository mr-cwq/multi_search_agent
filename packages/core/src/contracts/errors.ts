import type { AppErrorCategory, AppErrorCode } from "../domain/errors.js";

export interface ErrorFacet {
  readonly category: AppErrorCategory;
  readonly retryable: boolean;
  readonly httpStatus: number;
  readonly exitCode: number;
}

/**
 * One row per code. `httpStatus` and `exitCode` are numbers the *outside*
 * world sees, which is why they live here and not in the domain.
 *
 * Exit codes: 0 ok · 1 internal/unknown · 2 input · 3 budget · 4 cancelled · 5 policy.
 * One row departs from its category's number on purpose: `E_NO_EVIDENCE` is a
 * policy outcome of a run, and a run that failed exits 1 (ADR-0012's table), so
 * the row says 1 rather than 5.
 */
export const ERROR_REGISTRY: Readonly<Record<AppErrorCode, ErrorFacet>> = {
  E_INPUT_INVALID: { category: "input", retryable: false, httpStatus: 400, exitCode: 2 },
  E_INPUT_INVALID_OPTION: { category: "input", retryable: false, httpStatus: 400, exitCode: 2 },
  E_INPUT_INVALID_VALUE: { category: "input", retryable: false, httpStatus: 400, exitCode: 2 },
  E_LLM_TIMEOUT: { category: "transport", retryable: true, httpStatus: 504, exitCode: 1 },
  E_LLM_RATE_LIMIT: { category: "transport", retryable: true, httpStatus: 429, exitCode: 1 },
  E_LLM_SCHEMA: { category: "semantic", retryable: true, httpStatus: 502, exitCode: 1 },
  E_SEARCH_TIMEOUT: { category: "transport", retryable: true, httpStatus: 504, exitCode: 1 },
  E_SEARCH_QUOTA: { category: "transport", retryable: true, httpStatus: 429, exitCode: 1 },
  // A search that came back wrong rather than empty: 5xx, a rejected key, a
  // body that is not the JSON the adapter expects. Retryable, because none of
  // those say the question was bad.
  E_SEARCH_FAILED: { category: "transport", retryable: true, httpStatus: 502, exitCode: 1 },
  E_FETCH_TIMEOUT: { category: "transport", retryable: true, httpStatus: 504, exitCode: 1 },
  E_FETCH_TOO_LARGE: { category: "policy", retryable: false, httpStatus: 413, exitCode: 5 },
  E_FETCH_BLOCKED: { category: "policy", retryable: false, httpStatus: 403, exitCode: 5 },
  // A page that could not be had: connection reset, a 5xx, a redirect loop. It
  // is retryable because the next attempt may well work, and it is not policy
  // because nothing about the URL is refused.
  E_FETCH_FAILED: { category: "transport", retryable: true, httpStatus: 502, exitCode: 1 },
  // A run that read nothing it can cite. Not retryable — the same rounds at the
  // same queries would come back with the same nothing — and not an internal
  // fault, so the run ends `failed` with a reason rather than an apology.
  E_NO_EVIDENCE: { category: "policy", retryable: false, httpStatus: 422, exitCode: 1 },
  // The model wrote claims and the gate refused every one of them. Distinct from
  // `E_NO_EVIDENCE` because the fix is different: nothing was read is a search
  // problem, everything was unsupported is a drafting problem, and a run that
  // reports one as the other sends the reader to the wrong place (ADR-0021).
  E_NO_SUPPORTED_CLAIM: { category: "policy", retryable: false, httpStatus: 422, exitCode: 1 },
  // A run that exists and published no report — still queued, still running, or
  // ended without a gate step that succeeded. Not `E_STORE_NOT_FOUND`: the run is
  // there and the reader typed the right id, so exit 2 ("refused before a run
  // started") would send it looking for a typo it did not make. Not a 500 either:
  // "nothing published yet" is an answer, and the message says which state it read.
  E_REPORT_NOT_FOUND: { category: "notfound", retryable: false, httpStatus: 404, exitCode: 1 },
  E_BUDGET_EXCEEDED: { category: "budget", retryable: false, httpStatus: 402, exitCode: 3 },
  E_CANCELLED: { category: "cancel", retryable: false, httpStatus: 499, exitCode: 4 },
  E_STORE_SCHEMA_TOO_NEW: { category: "internal", retryable: false, httpStatus: 500, exitCode: 1 },
  E_STORE_BUSY: { category: "transport", retryable: true, httpStatus: 503, exitCode: 1 },
  E_STORE_NOT_FOUND: { category: "notfound", retryable: false, httpStatus: 404, exitCode: 2 },
  E_STORE_CONFLICT: { category: "conflict", retryable: false, httpStatus: 409, exitCode: 1 },
  E_INTERNAL: { category: "internal", retryable: false, httpStatus: 500, exitCode: 1 },
};

export function categoryOf(code: AppErrorCode): AppErrorCategory {
  return ERROR_REGISTRY[code].category;
}

export function exitCodeFor(code: AppErrorCode): number {
  return ERROR_REGISTRY[code].exitCode;
}

export function httpStatusFor(code: AppErrorCode): number {
  return ERROR_REGISTRY[code].httpStatus;
}

export function isRetryable(code: AppErrorCode): boolean {
  return ERROR_REGISTRY[code].retryable;
}
