import { createBraveSearchPort, braveJsonFetch, DEFAULT_BRAVE_ENDPOINT } from "../search/brave-search.js";
import { createReadabilityExtractor } from "../extract/readability-extractor.js";
import { createUndiciFetchPort, DEFAULT_USER_AGENT } from "../http/undici-fetch-port.js";
import { createRobotsParser } from "../http/robots-parser.js";
import { createSystemResolver } from "../http/system-resolver.js";
import { sha256Hex } from "../ids/hash.js";
import { createMemoryEvidenceStore } from "../memory/evidence-store.js";
import { recordingJsonFetch } from "../cassette/transports.js";
import { createDeterministicRewriter } from "../rewrite/deterministic.js";
import { createSystemClock } from "../time/clock.js";

import { createCircuitBreaker } from "../../application/circuit-breaker.js";
import { createPoliteFetcher } from "../../application/polite-fetch.js";
import { createRobotsPolicy } from "../../application/robots-policy.js";
import { resolveTarget } from "../../application/resolve-target.js";
import type { RetrieveDeps } from "../../application/retrieve.js";
import type { RetrievalMetrics } from "../../application/retrieval-metrics.js";
import type { CassetteCollector } from "../../application/cassette.js";
import type { Clock } from "../../ports/clock.js";
import type { EvidenceStore } from "../../ports/evidence-store.js";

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
 * A collector is optional and changes nothing but the search transport: the
 * fetcher's tee belongs to `recordRetrieval`, which wraps whatever fetcher it is
 * given. Recording is a tee over this deps object, never a second one.
 */
export interface LiveRetrievalOptions {
  /** The provider key. Live retrieval does not run without one. */
  readonly apiKey: string;
  /** The search endpoint. Defaults to the provider's own; a proxy or a fixture site says another. */
  readonly endpoint?: string;
  readonly userAgent?: string;
  /** When given, every provider exchange is also written into this collector. */
  readonly collector?: CassetteCollector;
  readonly clock?: Clock;
  readonly store?: EvidenceStore;
  readonly metrics?: RetrievalMetrics;
}

/**
 * Which URL the search dials: the environment's, or the provider's own.
 *
 * A function rather than a `??` at each call site, so "what happens when nobody
 * says" has one answer and a test can ask for it without reading the wiring.
 */
export function searchEndpointOf(config: { readonly searchEndpoint: string | null }): string {
  return config.searchEndpoint ?? DEFAULT_BRAVE_ENDPOINT;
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
  const transport = braveJsonFetch;
  const search = createBraveSearchPort({
    apiKey: options.apiKey,
    endpoint: options.endpoint ?? DEFAULT_BRAVE_ENDPOINT,
    json:
      options.collector === undefined
        ? transport
        : recordingJsonFetch(transport, options.collector),
  });

  return {
    rewriter: createDeterministicRewriter(),
    search,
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
