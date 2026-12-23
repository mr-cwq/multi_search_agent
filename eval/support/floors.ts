import type { Retrieval } from "@msa/core";

import type { MeasuredBytes } from "./replay.js";
import type { QuestionSpec } from "./regression.js";

/**
 * The floors one question has to clear, whoever ran it.
 *
 * Split out of the replay verdict because `gate:s1:live` asserts the same four
 * numbers against the open web. What differs between the two is only what can be
 * *added*: a replay also has to reproduce its recording's evidence, and a live run
 * cannot, because the pages it reads are not the pages that were recorded.
 *
 * `minEvidence`, `minFetchSuccessRate` and `maxAvgPageBytes` come from the
 * regression set, so a lowered floor is a `why` someone wrote down rather than a
 * number that drifted.
 */

export interface Floors {
  readonly evidence: number;
  readonly documents: number;
  readonly fetchRate: number;
  readonly avgPageBytes: number;
  /** One line per floor that was missed; empty when every floor held. */
  readonly failures: readonly string[];
}

/** Three documents: an answer resting on one page is not corroborated. */
export const MIN_DOCUMENTS = 3;

export function judgeFloors(
  spec: QuestionSpec,
  run: Retrieval,
  measured: MeasuredBytes,
  detail = "",
): Floors {
  const distinct = new Set(run.evidence.map((evidence) => evidence.url));
  const fetchRate = run.fetches.attempted === 0 ? 0 : run.fetches.succeeded / run.fetches.attempted;
  const avgPageBytes = measured.pages === 0 ? 0 : measured.total / measured.pages;
  const failures: string[] = [];

  if (run.evidence.length < spec.minEvidence) {
    failures.push(
      `minEvidence: ${String(run.evidence.length)} < ${String(spec.minEvidence)}${spec.why === undefined ? "" : ` (why: ${spec.why})`}`,
    );
  }

  if (distinct.size < MIN_DOCUMENTS) {
    failures.push(`documents: evidence came from ${String(distinct.size)} documents, needs ${String(MIN_DOCUMENTS)}`);
  }

  if (fetchRate < spec.minFetchSuccessRate) {
    failures.push(
      `minFetchSuccessRate: ${String(run.fetches.succeeded)}/${String(run.fetches.attempted)} = ${fetchRate.toFixed(2)} < ${String(spec.minFetchSuccessRate)}${detail}`,
    );
  }

  if (avgPageBytes > spec.maxAvgPageBytes) {
    failures.push(
      `maxAvgPageBytes: ${Math.round(avgPageBytes).toString()} > ${String(spec.maxAvgPageBytes)}`,
    );
  }

  return {
    evidence: run.evidence.length,
    documents: distinct.size,
    fetchRate,
    avgPageBytes,
    failures,
  };
}
