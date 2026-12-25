import { createReadabilityExtractor } from "../extract/readability-extractor.js";
import { createUndiciFetchPort, DEFAULT_USER_AGENT } from "../http/undici-fetch-port.js";
import { createRobotsParser } from "../http/robots-parser.js";
import { createSystemResolver } from "../http/system-resolver.js";
import { sha256Hex } from "../ids/hash.js";
import { createMemoryEvidenceStore } from "../memory/evidence-store.js";
import { createDeterministicRewriter } from "../rewrite/deterministic.js";
import { createSystemClock } from "../time/clock.js";

import { createCircuitBreaker } from "../../application/circuit-breaker.js";
import { createPoliteFetcher } from "../../application/polite-fetch.js";
import { createRobotsPolicy } from "../../application/robots-policy.js";
import { resolveTarget } from "../../application/resolve-target.js";
import type { RetrieveDeps } from "../../application/retrieve.js";
import type { RetrievalMetrics } from "../../application/retrieval-metrics.js";
import type { Clock } from "../../ports/clock.js";
import type { EvidenceStore } from "../../ports/evidence-store.js";
import type { SearchPort } from "../../ports/search.js";

/**
 * The retrieval a live run uses: real DNS, robots.txt, politeness, real sockets.
 *
 * One composition, because three callers need exactly this one and the two that
 * existed before had already started to differ. `msa eval record` wraps it to
 * keep a cassette, `gate:s1:live` calls it as-is, and anything that grows a
 * fourth caller inherits the same shape rather than a fourth copy of eight lines
 * of wiring.
 *
 * It lives among the adapters because it is the only layer allowed to know which
 * implementation fills each port — `application` may not import an adapter, and
 * the composition root may not be the CLI's alone.
 *
 * **The search leg arrives decided.** Since S4-09 which source a run searches is
 * `config.searchSource`, and the choice (provider or cassette directory, with or
 * without a recording tee) belongs to `createSearchFromConfig`. Taking a built
 * `SearchPort` here is what keeps the answer in one place: a second `if` on the
 * source inside this file would be a second place to change.
 */
export interface LiveRetrievalOptions {
  /** The search leg, already chosen from config (`createSearchFromConfig`). */
  readonly search: SearchPort;
  readonly userAgent?: string;
  readonly clock?: Clock;
  readonly store?: EvidenceStore;
  readonly metrics?: RetrievalMetrics;
}

export function createLiveRetrieval(options: LiveRetrievalOptions): RetrieveDeps {
  const resolver = createSystemResolver();
  const resolve = (url: string) => resolveTarget(resolver, url);
  const clock = options.clock ?? createSystemClock();
  const port = createUndiciFetchPort({ resolve });
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const robots = createRobotsPolicy({
    port,
    resolve,
    parser: createRobotsParser(),
    clock,
    userAgent,
  });

  return {
    rewriter: createDeterministicRewriter(),
    search: options.search,
    resolve,
    fetcher: createPoliteFetcher({ port, robots, clock }),
    extractor: createReadabilityExtractor(),
    store: options.store ?? createMemoryEvidenceStore(),
    clock,
    hash: sha256Hex,
    // One instance per wiring, and the wiring is built once per run: the promise
    // is "three failures in this run", so a new process starts with a closed circuit.
    breaker: createCircuitBreaker(),
    ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
  };
}
