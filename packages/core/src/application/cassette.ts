import type { AppError } from "../domain/errors.js";
import { appError } from "../domain/errors.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { FetchTarget } from "../ports/fetch.js";

import type { FetchedPage } from "./fetch-page.js";
import type { PoliteFetcher } from "./polite-fetch.js";
import { retrieve } from "./retrieve.js";
import type { Retrieval, RetrievalOptions, RetrieveDeps } from "./retrieve.js";

/**
 * A run written down, and the same run read back.
 *
 * An eval is only worth its runtime if the thing it measures can be repeated, so
 * a cassette holds everything that came in from outside — the provider's JSON per
 * query, and each page's HTML exactly as it arrived — and replaying it goes
 * through the same `retrieve` the CLI does. Nothing is re-implemented: the page
 * bytes are fed back into the real extractor, the provider bodies into the real
 * parser, so a replay fails when the code changes and not when the fixtures do.
 *
 * The recording is a tee, not a mode: `recordRetrieval` wraps the fetcher it is
 * given and keeps a copy of what passed through. That is why there is one code
 * path for live and replay, and why a cassette cannot drift from what the run
 * actually used.
 *
 * The clock is the exception that has to be pinned. A cassette carries
 * `recordedAt`, and replay freezes the clock there, because selection weighs a
 * page's age: without it, the same recording would rank differently a month
 * later and the eval would report a regression that never happened.
 */

/**
 * One HTTP exchange with the search provider, as the transport saw it.
 *
 * The body is kept verbatim rather than as parsed hits: replaying it through the
 * same adapter is what makes this a test of the mapping and not of a hand-built
 * `SearchHit` that agrees with whatever the adapter happens to do today.
 */
export interface CassetteExchange {
  readonly url: string;
  readonly status: number;
  readonly body: unknown;
  /**
   * The provider's `Retry-After`, verbatim, when it sent one.
   *
   * Optional so that every cassette recorded before the resilience ticket still
   * loads: a missing value means "the provider named no wait", which is exactly
   * what an old recording can honestly claim.
   */
  readonly retryAfter?: string | undefined;
}

/** One page, as the fetch gates accepted it. `html` is the raw source, not extracted text. */
export interface CassettePage {
  readonly url: string;
  readonly status: number;
  readonly mediaType: string;
  readonly charset: string;
  readonly html: string;
  /** Decoded size, as the recording measured it, so the byte budget stays honest. */
  readonly bytes: number;
}

export interface Cassette {
  readonly question: string;
  /** When the recording started. Replay runs at exactly this instant. */
  readonly recordedAt: number;
  readonly exchanges: readonly CassetteExchange[];
  readonly pages: readonly CassettePage[];
  /**
   * URLs the manifest names whose page file is gone.
   *
   * Loading keeps them rather than refusing: a page that has been deleted is a
   * question the eval is allowed to ask ("what does a dead page cost?"), and the
   * replay answers it as a `cassette_miss` instead of an unreadable cassette.
   */
  readonly missing: readonly string[];
}

/** A collector the recording sides of both ports write into. */
export interface CassetteCollector {
  readonly exchanges: CassetteExchange[];
  readonly pages: CassettePage[];
}

/** One piece of evidence, as a replay must reproduce it: where, and what it said. */
export interface ExpectedEvidence {
  readonly url: string;
  readonly offset: number;
  readonly quoteHash: string;
}

/**
 * What a recording produced, in the terms a replay can be compared on.
 *
 * No timestamps and no ids: a replay runs at a frozen clock and mints ids from
 * hashes, so identity and freshness are already implied. What is left is the one
 * thing a regression can change — which words, from which page, at which offset.
 */
export interface ExpectedRun {
  readonly documents: readonly string[];
  readonly evidence: readonly ExpectedEvidence[];
}

export function expectedRunOf(
  run: Retrieval,
  hash: (text: string) => string,
): ExpectedRun {
  return {
    documents: run.documents.map((document) => document.url),
    evidence: run.evidence.map((evidence) => ({
      url: evidence.url,
      offset: evidence.offset,
      quoteHash: hash(evidence.quote),
    })),
  };
}

export function createCassetteCollector(): CassetteCollector {
  return { exchanges: [], pages: [] };
}

/**
 * Tee for the fetcher the retrieval was given.
 *
 * It records what the gates already accepted — a page that was refused never
 * reaches here, which is right: a cassette of refusals would be a cassette of
 * this run's policy, not of the world.
 */
export function recordingFetcher(
  inner: RetrieveDeps["fetcher"],
  collector: CassetteCollector,
): Pick<PoliteFetcher, "fetch"> {
  return {
    fetch: async (target, signal, page) => {
      const fetched = await inner.fetch(target, signal, page);

      if (fetched.ok) {
        collector.pages.push({
          url: fetched.value.url,
          status: fetched.value.status,
          mediaType: fetched.value.mediaType,
          charset: fetched.value.charset,
          html: fetched.value.text,
          bytes: fetched.value.bytes,
        });
      }

      return fetched;
    },
  };
}

/**
 * Run one question and return the cassette that would reproduce it.
 *
 * `deps.search` must be a port whose transport already writes into the same
 * collector (see `recordingJsonFetch` in the adapters): the search side records
 * at the transport, not here, because the point is to keep the provider's bytes.
 */
export async function recordRetrieval(
  question: string,
  queries: readonly string[] | undefined,
  deps: RetrieveDeps,
  collector: CassetteCollector,
  options: RetrievalOptions = {},
): Promise<Result<{ cassette: Cassette; retrieval: Retrieval }, AppError>> {
  const recordedAt = deps.clock.now();

  const run = await retrieve(
    question,
    queries,
    { ...deps, fetcher: recordingFetcher(deps.fetcher, collector) },
    options,
  );

  if (!run.ok) {
    return run;
  }

  return ok({
    cassette: {
      question,
      recordedAt,
      exchanges: [...collector.exchanges],
      pages: [...collector.pages],
      missing: [],
    },
    retrieval: run.value,
  });
}

/** A page the cassette does not have. A broken recording, and it says so. */
function missedPage(url: string): AppError {
  return appError("E_FETCH_FAILED", `the cassette has no page for ${url}`, {
    reason: "cassette_miss",
    target: url,
  });
}

/** The recorded pages behind the fetcher seam, so every gate downstream runs unchanged. */
export function replayFetcher(cassette: Cassette): Pick<PoliteFetcher, "fetch"> {
  const pages = new Map(cassette.pages.map((page) => [page.url, page]));

  return {
    fetch: (target): Promise<Result<FetchedPage, AppError>> => {
      const page = pages.get(target.url);

      if (page === undefined) {
        return Promise.resolve(err(missedPage(target.url)));
      }

      return Promise.resolve(
        ok({
          url: page.url,
          status: page.status,
          mediaType: page.mediaType,
          charset: page.charset,
          text: page.html,
          bytes: page.bytes,
        }),
      );
    },
  };
}

/**
 * The address a replayed page pretends to live at: TEST-NET-3, set aside for
 * documentation and routed nowhere.
 */
export const REPLAY_ADDRESS = "203.0.113.10";

/**
 * `retrieve`'s resolve seam, without a resolver.
 *
 * Replay opens no socket, so the SSRF gate has nothing to protect and is not run
 * here: the addresses it would have approved are replaced by one that is
 * deliberately unroutable, and the cassette fetcher answers from a map. A caller
 * that wires this to a real port gets `ENETUNREACH`, which is the correct answer.
 */
export function replayResolve(): (url: string) => Promise<Result<FetchTarget, AppError>> {
  return (url) => {
    let parsed: URL;

    try {
      parsed = new URL(url);
    } catch {
      return Promise.resolve(
        err(appError("E_INPUT_INVALID_VALUE", `the cassette holds an unparsable URL: ${url}`)),
      );
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return Promise.resolve(
        err(appError("E_INPUT_INVALID_VALUE", `the cassette holds a non-http URL: ${url}`)),
      );
    }

    const scheme = parsed.protocol === "https:" ? "https" : "http";
    const port = parsed.port === "" ? (scheme === "https" ? 443 : 80) : Number(parsed.port);

    return Promise.resolve(
      ok({ url, scheme, host: parsed.hostname, port, addresses: [REPLAY_ADDRESS] }),
    );
  };
}
