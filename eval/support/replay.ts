import { join } from "node:path";

import {
  createCassetteSearchPort,
  createDeterministicRewriter,
  createMemoryEvidenceStore,
  createReadabilityExtractor,
  openCassetteStore,
  replayFetcher,
  replayResolve,
  retrieve,
  sha256Hex,
} from "@msa/core";
import type {
  Cassette,
  Clock,
  Retrieval,
  RetrievalMetrics,
  RetrieveDeps,
} from "@msa/core";

import type { QuestionSpec } from "./regression.js";

/**
 * Replay, and the verdict on one question.
 *
 * The deps here are the production ones with three substitutions: the search
 * transport reads a cassette, the fetcher reads a cassette, and the clock is
 * frozen at the moment the cassette was recorded. Nothing else is special — the
 * extractor, the chunker, the near-duplicate check and the store are the same
 * objects the CLI builds, which is the only way the eval says anything about the
 * code rather than about the eval.
 *
 * The frozen clock is not a convenience. Selection weighs how old a page is, so a
 * recording replayed a month later would rank differently if it ran on today's
 * date; pinning it makes the whole set a fixed point that only the code can move.
 */

export interface MeasuredBytes {
  /** Decoded bytes of every page the run accepted, as the metrics port saw them. */
  readonly total: number;
  readonly pages: number;
}

/** A metrics adapter that counts instead of rendering, so the eval can assert on bytes. */
export function measuringMetrics(): { metrics: RetrievalMetrics; bytes: () => MeasuredBytes } {
  const totals = { total: 0, pages: 0 };

  return {
    bytes: () => ({ total: totals.total, pages: totals.pages }),
    metrics: {
      sourceHit: () => undefined,
      sourceFail: () => undefined,
      fetchBytes: (bytes) => {
        totals.total += bytes;
        totals.pages += 1;
      },
      evidence: () => undefined,
    },
  };
}

export function frozenClock(at: number): Clock {
  return { now: () => at, sleep: () => Promise.resolve(false) };
}

export interface ReplayRig {
  readonly deps: RetrieveDeps;
  readonly bytes: () => MeasuredBytes;
}

/** Everything `retrieve` needs to read a cassette, with nothing that can reach a socket. */
export function replayRig(cassette: Cassette): ReplayRig {
  const measured = measuringMetrics();

  return {
    bytes: measured.bytes,
    deps: {
      rewriter: createDeterministicRewriter(),
      search: createCassetteSearchPort(cassette),
      resolve: replayResolve(),
      fetcher: replayFetcher(cassette),
      extractor: createReadabilityExtractor(),
      store: createMemoryEvidenceStore(),
      clock: frozenClock(cassette.recordedAt),
      hash: sha256Hex,
      metrics: measured.metrics,
    },
  };
}

export interface Verdict {
  readonly id: string;
  readonly ok: boolean;
  /** One line per rule that failed; empty when `ok`. */
  readonly failures: readonly string[];
  readonly evidence: number;
  readonly documents: number;
  readonly fetchRate: number;
  readonly avgPageBytes: number;
}

function ratio(part: number, whole: number): number {
  return whole === 0 ? 0 : part / whole;
}

/**
 * One question, replayed and judged.
 *
 * The rules are the ticket's, plus one: the replay must reproduce the recording's
 * own evidence. Without that the thresholds would happily pass on a run that
 * found eight passages of different text, which is a regression the numbers alone
 * cannot see.
 */
export async function evaluate(
  spec: QuestionSpec,
  cassetteDir: string,
): Promise<Verdict> {
  const store = openCassetteStore(cassetteDir);
  const loaded = store.load();

  if (!loaded.ok) {
    return failed(spec, [`cassette: ${loaded.error.message}`]);
  }

  const expected = store.loadExpected();

  if (!expected.ok) {
    return failed(spec, [`expected: ${expected.error.message}`]);
  }

  const rig = replayRig(loaded.value);
  const run = await retrieve(spec.question, rig.deps);

  if (!run.ok) {
    return failed(spec, [`run: ${run.error.code}: ${run.error.message}`]);
  }

  const value = run.value;
  const measured = rig.bytes();
  const distinct = new Set(value.evidence.map((evidence) => evidence.url));
  const fetchRate = ratio(value.fetches.succeeded, value.fetches.attempted);
  const avgPageBytes = ratio(measured.total, measured.pages);
  const failures: string[] = [];

  if (value.evidence.length < spec.minEvidence) {
    failures.push(
      `minEvidence: ${String(value.evidence.length)} < ${String(spec.minEvidence)}${spec.why === undefined ? "" : ` (why: ${spec.why})`}`,
    );
  }

  if (distinct.size < 3) {
    failures.push(`documents: evidence came from ${String(distinct.size)} documents, needs 3`);
  }

  if (fetchRate < spec.minFetchSuccessRate) {
    const missed = loaded.value.missing;
    const detail = missed.length === 0 ? "" : `; missing pages: ${missed.join(", ")}`;
    failures.push(
      `minFetchSuccessRate: ${value.fetches.succeeded}/${value.fetches.attempted} = ${fetchRate.toFixed(2)} < ${String(spec.minFetchSuccessRate)}${detail}`,
    );
  }

  if (avgPageBytes > spec.maxAvgPageBytes) {
    failures.push(
      `maxAvgPageBytes: ${Math.round(avgPageBytes).toString()} > ${String(spec.maxAvgPageBytes)}`,
    );
  }

  failures.push(...driftOf(value, expected.value));

  return {
    id: spec.id,
    ok: failures.length === 0,
    failures,
    evidence: value.evidence.length,
    documents: distinct.size,
    fetchRate,
    avgPageBytes,
  };
}

/** Evidence as `url | offset | quote digest`: the recording's answer, compared as a set. */
function digestOf(run: Retrieval): readonly string[] {
  return run.evidence
    .map((evidence) => `${evidence.url}|${String(evidence.offset)}|${sha256Hex(evidence.quote)}`)
    .sort();
}

function driftOf(run: Retrieval, expected: { evidence: readonly { url: string; offset: number; quoteHash: string }[] }): readonly string[] {
  const replay = digestOf(run);
  const recorded = expected.evidence
    .map((evidence) => `${evidence.url}|${String(evidence.offset)}|${evidence.quoteHash}`)
    .sort();

  const lost = recorded.filter((line) => !replay.includes(line));
  const added = replay.filter((line) => !recorded.includes(line));

  if (lost.length === 0 && added.length === 0) {
    return [];
  }

  return [
    `drift: ${String(added.length)} passages not in the recording, ${String(lost.length)} recorded passages gone (first: ${(added[0] ?? lost[0] ?? "").slice(0, 120)})`,
  ];
}

function failed(spec: QuestionSpec, failures: readonly string[]): Verdict {
  return {
    id: spec.id,
    ok: false,
    failures,
    evidence: 0,
    documents: 0,
    fetchRate: 0,
    avgPageBytes: 0,
  };
}

/** The directory a cassette lives in, given the repo root. */
export function cassetteDirOf(repoRoot: string, id: string): string {
  return join(repoRoot, "eval", "cassettes", id);
}
