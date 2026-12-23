import { sha256Hex } from "@msa/core";
import type { Retrieval } from "@msa/core";

/**
 * How much two runs of the same question agree.
 *
 * The measure is Jaccard over evidence identities — `url | offset | sha256(quote)`
 * — not over counts: two runs that each found ten passages of *different* text
 * are two runs that found nothing in common, and a count-based ratio would call
 * that perfect agreement.
 *
 * Why a floor exists at all: a research agent whose answer depends on which
 * minute it ran is not reproducible, and every later stage inherits that. 0.7 is
 * the ticket's number — high enough that the same question cannot yield two
 * unrelated page sets, loose enough for the web's own churn, ranking ties and a
 * provider that reorders its index between calls.
 *
 * Replay cannot decide it. A cassette is deterministic by construction, so two
 * replays agree at 1.0 no matter what the code does — the number would be a
 * property of the fixture, not of the pipeline. That is why the replay suite
 * prints `skipped (replay)` and the live gate is where the floor is asserted.
 */

export interface Overlap {
  /** Shared evidence identities divided by the union of both runs' identities. */
  readonly ratio: number;
  readonly shared: number;
  readonly either: number;
}

function identityOf(run: Retrieval): readonly string[] {
  return run.evidence.map(
    (evidence) => `${evidence.url}|${String(evidence.offset)}|${sha256Hex(evidence.quote)}`,
  );
}

export function overlapOf(left: Retrieval, right: Retrieval): Overlap {
  const first = new Set(identityOf(left));
  const second = new Set(identityOf(right));
  const shared = [...first].filter((identity) => second.has(identity)).length;
  const either = first.size + second.size - shared;

  return { ratio: either === 0 ? 0 : shared / either, shared, either };
}

/** The floor the live gate holds two runs of one question to. */
export const OVERLAP_FLOOR = 0.7;

export type OverlapMode = "replay" | "live";

/**
 * One line for the gate log, per mode.
 *
 * In replay the honest report is that the number is not decidable: printing
 * `skipped (replay)` with the reason is the difference between "we decided this
 * assertion does not apply here" and "this assertion quietly stopped running".
 */
export function overlapReport(overlap: Overlap, mode: OverlapMode): string {
  if (mode === "replay") {
    return "run-to-run overlap: skipped (replay) — a cassette is deterministic, so the ratio measures the fixture; gate:s1:live asserts the floor";
  }

  const verdict = overlap.ratio >= OVERLAP_FLOOR ? "ok" : "below floor";

  return `run-to-run overlap: ${overlap.ratio.toFixed(2)} (${String(overlap.shared)} of ${String(overlap.either)} identities shared, floor ${String(OVERLAP_FLOOR)}) — ${verdict}`;
}
