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

/**
 * A client whose answers depend on the path, for a page that reads two routes.
 *
 * The report page asks for `/runs/:id/report` first and, only when there is no report,
 * for `/runs/:id` — so a test of the second question needs two bodies to exist at once.
 * A path with no answer is a 500 with a code, so a page that asked the wrong thing
 * fails loudly instead of hanging.
 */
export function clientRouting(
  answers: Readonly<Record<string, { readonly body: unknown; readonly status?: number }>>,
): Client {
  return createClient({
    fetch: (url) => {
      const path = `${url.split("?")[0] ?? url}`;
      const answer = answers[path];
      const status = answer?.status ?? (answer === undefined ? 500 : 200);
      const body = answer?.body ?? { code: "E_INTERNAL", message: `no answer for ${path}` };

      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  });
}
