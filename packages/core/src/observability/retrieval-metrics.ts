import { appError } from "../domain/errors.js";
import type { AppErrorCode } from "../domain/errors.js";
import { METRIC_FAMILIES, METRIC_NAMES } from "../domain/metric-inventory.js";
import type { MetricFamily } from "../domain/metric-inventory.js";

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

export const SOURCE_FAIL_REASONS = ["timeout", "quota", "failed", "circuit_open"] as const;
export type SourceFailReason = (typeof SOURCE_FAIL_REASONS)[number];

export const FETCH_BYTE_KINDS = ["page"] as const;
export type FetchByteKind = (typeof FETCH_BYTE_KINDS)[number];

export const EVIDENCE_KINDS = ["kept", "near_duplicate"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const RETRIEVAL_METRIC_NAMES = {
  sourceHit: METRIC_NAMES.sourceHitTotal,
  sourceFail: METRIC_NAMES.sourceFailTotal,
  fetchBytes: METRIC_NAMES.fetchBytesTotal,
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
  /**
   * A query the circuit refused to send.
   *
   * Not a failure code: nothing new went wrong, the source is where three earlier
   * transport failures put it. It is its own method rather than a code in the
   * table above because the table answers "which code is this", and no code is.
   */
  sourceCircuitOpen(): void;
  fetchBytes(bytes: number): void;
  evidence(kept: number, nearDuplicates: number): void;
}

/**
 * The family's text, as the inventory declares it. Registering the same name with
 * a different help line would publish two descriptions of one metric — the read
 * side and the run side both register these three.
 */
function familySpec(name: string): MetricFamily {
  const spec = METRIC_FAMILIES.find((family) => family.name === name);
  if (spec === undefined) {
    throw appError("E_INTERNAL", `${name} is missing from the metric inventory`);
  }

  return spec;
}

export function createRetrievalMetrics(registry: MetricsRegistry): RetrievalMetricsAdapter {
  const hitSpec = familySpec(RETRIEVAL_METRIC_NAMES.sourceHit);
  const failSpec = familySpec(RETRIEVAL_METRIC_NAMES.sourceFail);
  const bytesSpec = familySpec(RETRIEVAL_METRIC_NAMES.fetchBytes);

  const sourceHit = registry.counter(hitSpec.name, hitSpec.help, hitSpec.labelNames);
  const sourceFail = registry.counter(failSpec.name, failSpec.help, failSpec.labelNames);
  const fetchBytes = registry.counter(bytesSpec.name, bytesSpec.help, bytesSpec.labelNames);
  // The gauge is not in the inventory: it describes the moment of a scrape, and a
  // ledger has no place for a value that is only true while the process works.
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

    sourceCircuitOpen: () => {
      // The constant is typed rather than checked: `satisfies` makes the compiler
      // prove it is on the whitelist, so the door is only spent where a value
      // really comes from data.
      sourceFail.inc({ reason: "circuit_open" satisfies SourceFailReason });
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
