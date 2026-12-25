import { readFileSync } from "node:fs";

import type { JsonFetch, JsonReply, JsonRequest } from "../../src/adapters/search/brave-search.js";

/**
 * A recorded provider response, replayed as the adapter's transport.
 *
 * The bodies in `test/fixtures/brave` are what Brave's web-search endpoint
 * returns, copied into a file so that mapping — which field is the snippet, how
 * a missing date behaves — is asserted against bytes rather than against a
 * hand-built object that agrees with whatever the adapter happens to do.
 *
 * Each replay also records the requests it was given, so a test can assert what
 * went over the wire without a network.
 */

export interface Cassette {
  readonly json: JsonFetch;
  readonly requests: readonly JsonRequest[];
}

export function recorded(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/brave/${name}.json`, import.meta.url), "utf8"),
  ) as unknown;
}

/** The same body every time; the request is captured and the reply is `status`. */
export function replay(
  body: unknown,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): Cassette {
  const requests: JsonRequest[] = [];

  return {
    requests,
    json: (request: JsonRequest): Promise<JsonReply> => {
      requests.push(request);

      return Promise.resolve({
        status,
        body,
        ...(headers === undefined ? {} : { headers }),
      });
    },
  };
}
