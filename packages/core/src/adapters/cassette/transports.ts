import type { Cassette } from "../../application/cassette.js";
import type { CassetteCollector } from "../../application/cassette.js";
import type { SearchPort } from "../../ports/search.js";

import { createBraveSearchPort } from "../search/brave-search.js";
import type { JsonFetch, JsonReply, JsonRequest } from "../search/brave-search.js";

/**
 * The provider's transport, recorded and replayed.
 *
 * Both directions stay at the transport on purpose. Replay could store parsed
 * `SearchHit`s and skip the adapter, but then the eval would stop exercising the
 * mapping from Brave's field names to the domain's — the one place a provider
 * change actually breaks something. So a cassette keeps the JSON body, and
 * replay hands it back to the same `createBraveSearchPort`.
 *
 * A URL that is not in the recording is a broken recording, not a provider
 * answer: it throws, the adapter reports `E_SEARCH_FAILED`, and the retrieval
 * counts that query as failed. Silently returning nothing would turn a stale
 * cassette into a quiet loss of evidence.
 */

/** The key a replayed port carries. No secret is read in replay mode, ever. */
export const CASSETTE_API_KEY = "cassette";

export function recordingJsonFetch(inner: JsonFetch, collector: CassetteCollector): JsonFetch {
  return async (request: JsonRequest): Promise<JsonReply> => {
    const reply = await inner(request);
    const retryAfter = reply.headers?.["retry-after"];

    collector.exchanges.push({
      url: request.url,
      status: reply.status,
      body: reply.body,
      // The one header the run acts on, kept so a replay can act on it too. A
      // recording made before this existed simply has none.
      ...(retryAfter === undefined ? {} : { retryAfter }),
    });

    return reply;
  };
}

export function replayJsonFetch(cassette: Cassette): JsonFetch {
  const recorded = new Map(cassette.exchanges.map((exchange) => [exchange.url, exchange]));

  return (request: JsonRequest): Promise<JsonReply> => {
    const exchange = recorded.get(request.url);

    if (exchange === undefined) {
      return Promise.reject(
        new Error(`the cassette recorded no exchange for ${request.url}`),
      );
    }

    return Promise.resolve({
      status: exchange.status,
      body: exchange.body,
      ...(exchange.retryAfter === undefined ? {} : { headers: { "retry-after": exchange.retryAfter } }),
    });
  };
}

/**
 * The whole search leg of a replay: the real adapter, a recorded transport.
 *
 * This is what "same port as the real one" means here — there is no cassette
 * search adapter to keep in step, because the adapter was never the part that had
 * to change.
 */
export function createCassetteSearchPort(cassette: Cassette): SearchPort {
  return createBraveSearchPort({ apiKey: CASSETTE_API_KEY, json: replayJsonFetch(cassette) });
}
