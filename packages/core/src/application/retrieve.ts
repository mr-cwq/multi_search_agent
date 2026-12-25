import type { ChunkPolicy } from "../domain/chunk.js";
import { categoryOf } from "../contracts/errors.js";
import type { AppError, AppErrorCode } from "../domain/errors.js";
import { appError } from "../domain/errors.js";
import type { Document, Evidence, PageIngest } from "../domain/evidence.js";
import { fetchSkipOf } from "../domain/fetch-skip.js";
import type { FetchSkipReason } from "../domain/fetch-skip.js";
import {
  NEAR_DUPLICATE_REASON,
  isNearDuplicate,
  nearDuplicateDetail,
  shinglesOf,
  similarityOf,
} from "../domain/near-duplicate.js";
import type { Shingles } from "../domain/near-duplicate.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { SearchHit } from "../domain/search-hit.js";
import { selectSources } from "../domain/selection.js";
import type { Candidate, SourcePolicy } from "../domain/selection.js";
import type { Clock } from "../ports/clock.js";
import type { EvidenceStore } from "../ports/evidence-store.js";
import type { PageExtractor } from "../ports/extract.js";
import type { FetchTarget } from "../ports/fetch.js";
import type { QueryRewriter } from "../ports/query-rewriter.js";
import type { SearchIdentity, SearchPort } from "../ports/search.js";

import { keyedCircuitOf } from "./circuit-breaker.js";
import type { CircuitBreaker } from "./circuit-breaker.js";
import { STEP_FETCH_BUDGET_MS, createFetchBudget } from "./fetch-budget.js";
import { DEFAULT_FETCH_POLICY } from "./fetch-page.js";
import { ingestPage } from "./ingest-page.js";
import type { IngestedPage } from "./ingest-page.js";
import type { PoliteFetcher } from "./polite-fetch.js";
import { NO_RETRIEVAL_METRICS } from "./retrieval-metrics.js";
import type { RetrievalMetrics } from "./retrieval-metrics.js";

/**
 * One question, read: (queries | rewrite) → search → select → fetch → extract →
 * chunk → drop near-duplicates → store.
 *
 * **Whose queries these are is the caller's choice.** A run that planned its
 * search hands the plan's sub-queries in as `queries` and they are searched
 * verbatim, in order, with the rewriter never consulted — the plan owns the
 * queries (ADR-0011). A caller with no plan passes nothing (or an empty list) and
 * the deterministic rewriter answers, which is exactly what S1 did.
 *
 * The order of the legs is the design, so it is worth stating why each one sits
 * where it does.
 *
 * - **Search everything before fetching anything.** Selection can only spend the
 *   fetch budget well if it has seen every hit; fetching as hits arrive would
 *   make the budget a race.
 * - **Fetch sequentially, in rank order.** Not for politeness — the gate already
 *   handles that — but because which copy of a reposted article survives must be
 *   decided by rank, not by which response came back first.
 * - **Store once, at the end, in one transaction.** A cancelled or failed
 *   retrieval writes nothing at all, so there is no half-read run whose evidence
 *   has to be explained later.
 *
 * A skip is a URL that is *not* evidence, and it is always recorded with the code
 * and reason that decided it. A decision (over budget, near duplicate) records
 * `code: null`: nothing failed, the run chose.
 */

/** One URL the retrieval decided not to keep, and why. */
export interface RetrievalSkip {
  readonly reason: FetchSkipReason;
  /** The failure that produced the skip; `null` when the run chose not to fetch it. */
  readonly code: AppErrorCode | null;
  readonly url: string;
  readonly detail: string;
}

/** What one question produced. */
export interface Retrieval {
  readonly question: string;
  /** The sub-queries the rewriter asked, in the order they were searched. */
  readonly queries: readonly string[];
  /** Every stored document, in rank order. */
  readonly documents: readonly Document[];
  /** Every stored passage, grouped by document, in offset order within each. */
  readonly evidence: readonly Evidence[];
  /** Every URL that did not become evidence, in the order it was dropped. */
  readonly skips: readonly RetrievalSkip[];
  /**
   * Pages dialled, and pages that answered with something readable.
   *
   * A near-duplicate counts as a success here: the fetch worked, the run decided
   * not to keep the copy. The ratio is what tells a thin run from a broken one,
   * so it is reported rather than left for a caller to infer from `skips`.
   */
  readonly fetches: { readonly attempted: number; readonly succeeded: number };
}

export interface RetrieveDeps {
  readonly rewriter: QueryRewriter;
  readonly search: SearchPort;
  /** `resolveTarget` in production: the same guard robots.txt goes through. */
  readonly resolve: (url: string) => Promise<Result<FetchTarget, AppError>>;
  /** The politeness gate, already carrying robots and the socket budget. */
  readonly fetcher: Pick<PoliteFetcher, "fetch">;
  readonly extractor: PageExtractor;
  readonly store: EvidenceStore;
  readonly clock: Clock;
  /** SHA-256 in production; passage identity and the document's HTML digest both use it. */
  readonly hash: (text: string) => string;
  readonly metrics?: RetrievalMetrics;
  /**
   * The source's circuit, when this run keeps one.
   *
   * One instance per run, because the promise is "three failures in this run" —
   * a resumed run in a new process has not yet failed anything. Absent for a
   * suite about something else, where nothing is dialled that could be down.
   */
  readonly breaker?: CircuitBreaker | undefined;
}

export interface RetrievalOptions {
  /** Reputation lists, freshness weight and the fetch budget. */
  readonly policy?: SourcePolicy;
  /** How coarse the passages are. Defaults to {@link CHUNK_DEFAULTS}. */
  readonly chunk?: ChunkPolicy;
  /** Hits per query; the provider may return fewer. */
  readonly searchLimit?: number;
  /** Cancels the retrieval. Nothing is stored if it fires before the store step. */
  readonly signal?: AbortSignal;
}

function cancelled(): AppError {
  return appError("E_CANCELLED", "the retrieval was cancelled", { reason: "cancelled" });
}

/**
 * A function, not an inline `signal?.aborted === true`: after an `await` the type
 * of the earlier narrowing makes a fresh comparison look impossible to the
 * compiler, and the check has to be re-made on every leg anyway.
 */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * A failure that names a fetch reason is this URL's problem and becomes a skip;
 * anything else is the run's problem and `null` sends it back to the caller, so no
 * leg can swallow a store or config fault by accident.
 */
function skipFrom(error: AppError, url: string): RetrievalSkip | null {
  const known = fetchSkipOf(error);

  if (known === null) {
    return null;
  }

  return {
    code: error.code,
    reason: known.reason,
    url: known.url === "" ? url : known.url,
    detail: error.message,
  };
}

/**
 * The one condition that makes an empty answer a failure rather than a thin answer.
 */
function everyQueryFailed(queries: number, failures: number, hits: number): boolean {
  return hits === 0 && failures > 0 && failures === queries;
}

/**
 * A query the circuit refused to send, as the failure the round reports.
 *
 * It is `E_SEARCH_FAILED` and not a code of its own: nothing new went wrong, the
 * source is in the state three earlier failures put it in, and a run's exit code
 * should not change because the same outage was met one query later. The detail
 * says which source, so a reader can tell a skipped query from a refused one.
 */
function circuitOpenError(identity: SearchIdentity): AppError {
  return appError(
    "E_SEARCH_FAILED",
    `the search source ${identity.source} at ${identity.endpoint} was skipped: its circuit is open`,
    { reason: "circuit_open", source: identity.source, endpoint: identity.endpoint },
  );
}

/** A page that passed every gate and is not a near-duplicate of one already kept. */
interface Kept {
  readonly candidate: Candidate;
  readonly page: IngestedPage;
  readonly shingles: Shingles;
  readonly fetchedAt: number;
}

function pageIngestOf(kept: Kept): PageIngest {
  return {
    url: kept.page.url,
    text: kept.page.text,
    htmlHash: kept.page.htmlHash,
    bytes: kept.page.bytes,
    fetchedAt: kept.fetchedAt,
    // The date comes from the search hit that made this URL worth fetching; the
    // page's own claim about it is not what put it on the list.
    evidence: kept.page.passages.map((passage) => ({
      ...passage,
      publishedAt: kept.candidate.publishedAt,
    })),
  };
}

export async function retrieve(
  question: string,
  queries: readonly string[] | undefined,
  deps: RetrieveDeps,
  options: RetrievalOptions = {},
): Promise<Result<Retrieval, AppError>> {
  const metrics = deps.metrics ?? NO_RETRIEVAL_METRICS;
  const { signal } = options;

  if (aborted(signal)) {
    return err(cancelled());
  }

  // The plan's queries, or the rewriter's. Decided once, here, so there is no
  // path through this function that consults both or neither. The plan's list is
  // copied: the `Retrieval` outlives this call and reports what it searched, so it
  // must own the list rather than alias one a caller may still hold.
  const asked =
    queries !== undefined && queries.length > 0
      ? ok<readonly string[]>([...queries])
      : deps.rewriter.rewrite(question);

  if (!asked.ok) {
    return asked;
  }

  // The search leg. A failed query is one query's loss, not the run's: the other
  // queries may still carry the answer. Only a total failure stops the retrieval.
  const hits: SearchHit[] = [];
  let failures = 0;
  let firstFailure: AppError | null = null;

  // The circuit is kept per source *and* endpoint, and only when the port can name
  // both: a fixture with no address is not a source that can be down, and counting
  // its failures together would invent a source nobody can point at.
  const circuit = keyedCircuitOf(deps.search.identity, deps.breaker);

  for (const query of asked.value) {
    if (aborted(signal)) {
      return err(cancelled());
    }

    if (circuit !== null && !circuit.breaker.allow(circuit.key)) {
      // This round had queries left when the circuit opened: they are skipped, not
      // dialled, and each one is counted as the skip it is rather than as a failure
      // the source never had a chance to have.
      metrics.sourceCircuitOpen();
      failures += 1;
      firstFailure ??= circuitOpenError(circuit.identity);

      continue;
    }

    const found = await deps.search.search(query, {
      ...(options.searchLimit === undefined ? {} : { limit: options.searchLimit }),
      ...(signal === undefined ? {} : { signal }),
    });

    if (!found.ok) {
      if (found.error.code === "E_CANCELLED") {
        return found;
      }

      failures += 1;
      firstFailure ??= found.error;
      metrics.sourceFail(found.error.code);

      // Only transport failures count towards a circuit: a malformed request or a
      // policy refusal is this run's own doing, and stopping the source for it
      // would hide the mistake behind a healthy-looking skip.
      if (circuit !== null && categoryOf(found.error.code) === "transport") {
        circuit.breaker.failed(circuit.key);
      }

      continue;
    }

    // An empty answer is an answer: the source is up, it just had nothing.
    if (circuit !== null) {
      circuit.breaker.succeeded(circuit.key);
    }

    metrics.sourceHit(found.value.length);
    hits.push(...found.value);
  }

  if (everyQueryFailed(asked.value.length, failures, hits.length) && firstFailure !== null) {
    return err(firstFailure);
  }

  const selected = selectSources(hits, options.policy ?? {}, deps.clock.now());

  if (!selected.ok) {
    return selected;
  }

  const skips: RetrievalSkip[] = selected.value.skipped.map((skip) => ({
    reason: skip.reason,
    code: null,
    url: skip.url,
    detail: skip.detail,
  }));
  const kept: Kept[] = [];
  let attempted = 0;
  let succeeded = 0;
  let nearDuplicatePassages = 0;

  // Twenty seconds of this round's wall time, spent by the pages it dials. The
  // budget is measured from the moment fetching starts, so the searches above —
  // which the run has to do to know what to fetch — are not charged to it.
  const budget = createFetchBudget(deps.clock);

  for (const candidate of selected.value.chosen) {
    if (aborted(signal)) {
      return err(cancelled());
    }

    const remaining = budget.remainingMs();

    if (remaining <= 0) {
      // Nothing is left to spend: the page is skipped with the reason the budget
      // ran out, and the round keeps whatever it read rather than failing whole.
      skips.push({
        reason: "timeout",
        code: "E_FETCH_TIMEOUT",
        url: candidate.url,
        detail: `the round's ${String(STEP_FETCH_BUDGET_MS)}ms fetch budget was spent before this candidate`,
      });

      continue;
    }

    const target = await deps.resolve(candidate.url);

    if (!target.ok) {
      const skip = skipFrom(target.error, candidate.url);

      if (skip === null) {
        return target;
      }

      skips.push(skip);

      continue;
    }

    attempted += 1;
    // What is left of the round caps this page's deadline: a page allowed to run
    // for its full timeout when five seconds remain would spend the round twice.
    const pageTimeoutMs = Math.min(remaining, DEFAULT_FETCH_POLICY.timeoutMs);
    const fetched = await deps.fetcher.fetch(target.value, signal, { timeoutMs: pageTimeoutMs });

    if (!fetched.ok) {
      if (fetched.error.code === "E_CANCELLED") {
        return fetched;
      }

      const skip = skipFrom(fetched.error, candidate.url);

      if (skip === null) {
        return fetched;
      }

      skips.push(skip);

      continue;
    }

    succeeded += 1;
    metrics.fetchBytes(fetched.value.bytes);

    const fetchedAt = deps.clock.now();
    const ingested = ingestPage(fetched.value, { extractor: deps.extractor, hash: deps.hash }, options.chunk);

    if (!ingested.ok) {
      const skip = skipFrom(ingested.error, candidate.url);

      if (skip === null) {
        return ingested;
      }

      skips.push(skip);

      continue;
    }

    const shingles = shinglesOf(ingested.value.text);
    const twin = kept.find((existing) => isNearDuplicate(existing.shingles, shingles));

    if (twin !== undefined) {
      nearDuplicatePassages += ingested.value.passages.length;
      skips.push({
        reason: NEAR_DUPLICATE_REASON,
        code: null,
        url: candidate.url,
        detail: nearDuplicateDetail(
          candidate.url,
          twin.candidate.url,
          similarityOf(twin.shingles, shingles),
        ),
      });

      continue;
    }

    kept.push({ candidate, page: ingested.value, shingles, fetchedAt });
  }

  const stored = deps.store.transaction(() => {
    const documents: Document[] = [];
    const evidence: Evidence[] = [];

    for (const entry of kept) {
      const written = deps.store.storePage(pageIngestOf(entry));

      if (!written.ok) {
        return written;
      }

      documents.push(written.value.document);
      evidence.push(...written.value.evidence);
    }

    return ok({ documents, evidence });
  });

  if (!stored.ok) {
    return stored;
  }

  metrics.evidence(stored.value.evidence.length, nearDuplicatePassages);

  return ok({
    question,
    queries: asked.value,
    documents: stored.value.documents,
    evidence: stored.value.evidence,
    skips,
    fetches: { attempted, succeeded },
  });
}
