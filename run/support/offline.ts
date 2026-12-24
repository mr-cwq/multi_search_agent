import { sha256Hex } from "../../packages/core/src/adapters/ids/hash.js";
import { createRobotsParser } from "../../packages/core/src/adapters/http/robots-parser.js";
import { createDeterministicRewriter } from "../../packages/core/src/adapters/rewrite/deterministic.js";
import { createPoliteFetcher } from "../../packages/core/src/application/polite-fetch.js";
import { createRobotsPolicy } from "../../packages/core/src/application/robots-policy.js";
import type { RetrieveDeps } from "../../packages/core/src/application/retrieve.js";
import type { AppError } from "../../packages/core/src/domain/errors.js";
import { ok } from "../../packages/core/src/domain/result.js";
import type { Result } from "../../packages/core/src/domain/result.js";
import type { SearchHit } from "../../packages/core/src/domain/search-hit.js";
import type { Clock } from "../../packages/core/src/ports/clock.js";
import type { EvidenceStore } from "../../packages/core/src/ports/evidence-store.js";
import type { FetchResponse, FetchTarget } from "../../packages/core/src/ports/fetch.js";

import { createPark } from "./park.js";
import type { Park } from "./park.js";

/**
 * The world a run reads, without a socket in it: a search that answers from a
 * table, a site that serves one page, and the real gates in between.
 *
 * **The real gates, on purpose.** Only the two ends are fake — the provider's
 * answer and the host's bytes. Selection, robots, the politeness gap, the socket
 * budget, capped reads, extraction, chunking, near-duplicates and the evidence
 * store are the ones a live run uses. A suite that faked those too would be a
 * suite about its own fakes.
 *
 * Every world has its own host, because the politeness gate serialises per
 * origin: two runs sharing one host are queued by design, and a case about the
 * *socket* budget has to be able to tell that apart from one host's turn.
 */

/** The sentence every fixture page carries: long enough to chunk, short enough to cite. */
export const PAGE_SENTENCE =
  "FTS5 ranks documents by bm25 by default, and a column weight can make a title match outweigh a " +
  "body match. The rank is recomputed on every write, which is why a contentless table restates the " +
  "row it is ranking, and why an external-content table needs the same restatement.";

export interface OfflineWorldOptions {
  /** The host every page lives on. Distinct per run, or the politeness gate queues them. */
  readonly host: string;
  /** Sockets one process may hold at once. The production default is six. */
  readonly socketBudget?: number;
  /** Hits per query. One is enough for a report; several make a socket case worth writing. */
  readonly hitsPerQuery?: number;
  /** Hold every page request until the test releases it. */
  readonly parkPages?: boolean;
  /**
   * Told when a page request arrives, before it is parked. The in-process suite
   * does not need it; a child process does, because stdout is the only way it can
   * say "the run is now blocked on a page" to the test that will kill it.
   */
  readonly onPage?: (path: string) => void;
}

export interface OfflineWorld {
  /** Each query the run actually sent, in order. */
  readonly searches: readonly string[];
  /** Each page path dialled, in order; robots.txt is not a page. */
  readonly pages: readonly string[];
  /** Where a parked page stops. Nothing parks unless `parkPages` is on. */
  readonly park: Park;
  /**
   * The retrieval one run over this world uses.
   *
   * The **gate** — the socket budget, the per-host turn, the robots cache — is
   * the world's and is shared by every run built from it, because that is what
   * one process holding six sockets means. The **search** is the run's, because
   * which host answers a query is what tells two runs apart.
   */
  retrievalFor(store: EvidenceStore, clock: Clock, host?: string): RetrieveDeps;
}

function pageHtml(): string {
  return `<html><head><title>Fixture page</title></head><body><p>${PAGE_SENTENCE}</p></body></html>`;
}

function response(url: string, contentType: string, body: string): FetchResponse {
  const payload = new TextEncoder().encode(body);

  return {
    url,
    status: 200,
    headers: { "content-type": contentType },
    body: (async function* chunks() {
      // A chunk costs a turn of the event loop, the way a socket's does.
      await Promise.resolve();
      yield payload;
    })(),
    discard: () => undefined,
  };
}

export function createOfflineWorld(options: OfflineWorldOptions): OfflineWorld {
  const defaultHost = options.host;
  const hitsPerQuery = options.hitsPerQuery ?? 1;
  const searches: string[] = [];
  const pages: string[] = [];
  const park = createPark();

  const target = (url: string): FetchTarget => {
    const parsed = new URL(url);

    return {
      url,
      scheme: "https",
      host: parsed.hostname,
      port: 443,
      addresses: ["127.0.0.1"],
    };
  };

  const resolve = (url: string): Promise<Result<FetchTarget, AppError>> => Promise.resolve(ok(target(url)));

  const port = {
    fetch: async (fetchTarget: FetchTarget): Promise<Result<FetchResponse, AppError>> => {
      const path = new URL(fetchTarget.url).pathname;

      if (path === "/robots.txt") {
        // Allow everything: this suite is about the scheduler, and a host that
        // refused would be a second suite about the gate.
        return ok(response(fetchTarget.url, "text/plain; charset=utf-8", "User-agent: *\nAllow: /\n"));
      }

      pages.push(path);
      options.onPage?.(path);

      if (options.parkPages === true) {
        await park.enter();
      }

      return ok(response(fetchTarget.url, "text/html; charset=utf-8", pageHtml()));
    },
  };

  // Built on the first run and kept: one process, one gate, however many runs it drives.
  let gate: { readonly clock: Clock; readonly fetcher: ReturnType<typeof createPoliteFetcher> } | null = null;

  const gateFor = (clock: Clock): ReturnType<typeof createPoliteFetcher> => {
    if (gate === null) {
      gate = {
        clock,
        fetcher: createPoliteFetcher({
          port,
          robots: createRobotsPolicy({
            port,
            resolve,
            parser: createRobotsParser(),
            clock,
            userAgent: "msa-run-suite",
          }),
          clock,
          ...(options.socketBudget === undefined ? {} : { policy: { maxConcurrent: options.socketBudget } }),
        }),
      };
    }

    return gate.fetcher;
  };

  return {
    get searches() {
      return [...searches];
    },

    get pages() {
      return [...pages];
    },

    park,

    retrievalFor: (store, clock, host = defaultHost) => {
      const origin = `https://${host}`;

      return {
        rewriter: createDeterministicRewriter(),
        // The URL carries no query string on purpose: a passage's identity is
        // `url#offset`, and a citation a case writes before the run starts has to
        // be a stable string.
        search: {
          search: (query: string): Promise<Result<readonly SearchHit[], AppError>> => {
            searches.push(query);

            return Promise.resolve(
              ok(
                Array.from({ length: hitsPerQuery }, (_unused, index) => ({
                  url: `${origin}/doc/${String(index)}`,
                  title: `Fixture page ${String(index)}`,
                  snippet: PAGE_SENTENCE.slice(0, 60),
                  publishedAt: null,
                })),
              ),
            );
          },
        },
        resolve,
        fetcher: gateFor(clock),
        // One fixed extraction of the one page every path serves: the extractor is
        // the readability adapter's contract, not its implementation.
        extractor: {
          extract: () => ({ title: "Fixture page", blocks: [PAGE_SENTENCE] }),
        },
        store,
        clock,
        hash: sha256Hex,
      };
    },
  };
}
