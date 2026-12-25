import { createClient } from "../../src/api/client";
import type { Client } from "../../src/api/client";

/**
 * A client backed by a transport that answers one canned body.
 *
 * Not a stub of the client: the whole point is that a view test exercises the same
 * validation a browser does — the schema, the three kinds, the sentence — so a view
 * that renders an unexpected shape fails here rather than on someone's screen.
 */
export function clientAnswering(body: unknown, status = 200): Client {
  return createClient({
    fetch: () =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      ),
  });
}

/** A transport that never reached anything. */
export function clientUnreachable(): Client {
  return createClient({ fetch: () => Promise.reject(new TypeError("fetch failed")) });
}
