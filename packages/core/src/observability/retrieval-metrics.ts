import type { AppErrorCode } from "../domain/errors.js";
import { appError } from "../domain/errors.js";

import type { MetricsRegistry } from "./metrics.js";

/**
 * The four metric families a retrieval reports into, and the only label values
 * they are allowed to use.
 *
 * Cardinality is the thing that kills a scrape: a label whose value comes from
 * data (a URL, a query, an error message) turns one series into as many as the
 * run happened to see. So every label here iterates a closed list, the list is
 * exported, and `retrieval-metrics.test.ts` asserts that what `render()` emits
 * and what the lists declare are the same set — in both directions. A new value
 * that nobody registered throws at the door; one that is registered but never
 * emitted fails the guard test.
 *
 * The counters carry the `_total` suffix the registry now demands. The suffix is
 * not decoration: it is what tells a query author that `rate()` on two scrapes is
 * the per-second answer, and the registry refuses a counter without it.
 */

export const SOURCE_OUTCOMES = ["hit", "empty"] as const;
export type SourceOutcome = (typeof SOURCE_OUTCOMES)[number];

export const SOURCE_FAIL_REASONS = ["timeout", "quota", "failed"] as const;
export type SourceFailReason = (typeof SOURCE_FAIL_REASONS)[number];

export const FETCH_BYTE_KINDS = ["page"] as const;
export type FetchByteKind = (typeof FETCH_BYTE_KINDS)[number];

export const EVIDENCE_KINDS = ["kept", "near_duplicate"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const RETRIEVAL_METRIC_NAMES = {
  sourceHit: "msa_source_hit_total",
  sourceFail: "msa_source_fail_total",
  fetchBytes: "msa_fetch_bytes_total",
  evidenceCount: "msa_evidence_count",
} as const;

/**
 * A label value, or a startup-shaped failure. Exported because the guard test has
 * to prove the door is locked, and because the same door should be used by any
 * future family added here.
 */
export function boundedLabel<T extends string>(
  label: string,
  allowed: readonly T[],
  value: string,
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw appError("E_INTERNAL", `metric label ${label} has no value "${value}"`);
  }

  return value as T;
}

/** How a failed query reads in the ledger. Every code has an answer, none is silent. */
const FAIL_REASON: Readonly<Record<AppErrorCode, SourceFailReason>> = {
  E_SEARCH_TIMEOUT: "timeout",
  E_SEARCH_QUOTA: "quota",
  E_SEARCH_FAILED: "failed",
  E_INPUT_INVALID: "failed",
  E_INPUT_INVALID_OPTION: "failed",
  E_INPUT_INVALID_VALUE: "failed",
  E_LLM_TIMEOUT: "failed",
  E_LLM_RATE_LIMIT: "failed",
  E_LLM_SCHEMA: "failed",
  E_FETCH_TIMEOUT: "failed",
  E_FETCH_TOO_LARGE: "failed",
  E_FETCH_BLOCKED: "failed",
  E_NO_EVIDENCE: "failed",
  E_NO_SUPPORTED_CLAIM: "failed",
  // A read that found no report never comes from a query, but the table is total
  // on purpose: a code without an answer here would make a failure silent.
  E_REPORT_NOT_FOUND: "failed",
  E_FETCH_FAILED: "failed",
  E_BUDGET_EXCEEDED: "failed",
  E_CANCELLED: "failed",
  E_STORE_SCHEMA_TOO_NEW: "failed",
  E_STORE_BUSY: "failed",
  E_STORE_NOT_FOUND: "failed",
  E_STORE_CONFLICT: "failed",
  E_INTERNAL: "failed",
};

export interface RetrievalMetricsAdapter {
  sourceHit(hits: number): void;
  sourceFail(code: AppErrorCode): void;
  fetchBytes(bytes: number): void;
  evidence(kept: number, nearDuplicates: number): void;
}

export function createRetrievalMetrics(registry: MetricsRegistry): RetrievalMetricsAdapter {
  const sourceHit = registry.counter(
    RETRIEVAL_METRIC_NAMES.sourceHit,
    "Queries asked of a source, by whether any hit came back",
    ["outcome"],
  );
  const sourceFail = registry.counter(
    RETRIEVAL_METRIC_NAMES.sourceFail,
    "Queries a source failed to answer, by reason",
    ["reason"],
  );
  const fetchBytes = registry.counter(
    RETRIEVAL_METRIC_NAMES.fetchBytes,
    "Decoded bytes of pages that reached extraction",
    ["kind"],
  );
  const evidenceCount = registry.gauge(
    RETRIEVAL_METRIC_NAMES.evidenceCount,
    "Passages kept, and passages lost to a page that read as a near-duplicate",
    ["kind"],
  );

  // The two constant labels are typed, not checked: `satisfies` makes the compiler
  // prove they are on the whitelist, so the door is only spent where a value really
  // comes from data (`outcome`, `reason`).
  const pageKind = "page" satisfies FetchByteKind;

  return {
    sourceHit: (hits: number) => {
      const outcome = boundedLabel<SourceOutcome>(
        "outcome",
        SOURCE_OUTCOMES,
        hits > 0 ? "hit" : "empty",
      );

      sourceHit.inc({ outcome });
    },

    sourceFail: (code: AppErrorCode) => {
      sourceFail.inc({ reason: boundedLabel("reason", SOURCE_FAIL_REASONS, FAIL_REASON[code]) });
    },

    fetchBytes: (bytes: number) => {
      fetchBytes.inc({ kind: pageKind }, bytes);
    },

    evidence: (kept: number, nearDuplicates: number) => {
      evidenceCount.set(kept, { kind: "kept" satisfies EvidenceKind });
      evidenceCount.set(nearDuplicates, { kind: "near_duplicate" satisfies EvidenceKind });
    },
  };
}
