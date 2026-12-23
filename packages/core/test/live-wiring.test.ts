import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createLiveRetrieval } from "../src/adapters/wiring/live-retrieval.js";
import { createCassetteCollector } from "../src/application/cassette.js";
import type { FetchTarget } from "../src/ports/fetch.js";

/**
 * The live composition, asserted at the one seam that needs no credentials.
 *
 * Three callers share this function, and what they all depend on is that the
 * chain they get is the production one: a name goes through the machine's DNS, a
 * name that does not resolve comes back as a skip the run can report, and nothing
 * on the way throws. A fake key is enough for that — a name that does not resolve
 * means no socket is opened, so these cases are offline and keyless.
 */

const UNRESOLVABLE = "nothing-resolves-here.invalid";

function targetFor(host: string): FetchTarget {
  return { url: `https://${host}/page`, scheme: "https", host, port: 443, addresses: [] };
}

describe("the live retrieval composition", () => {
  it(
    "reports an unresolvable host as a skip instead of a crash",
    async () => {
      const deps = createLiveRetrieval({ apiKey: "not-a-real-key" });

      const resolved = await deps.resolve(`https://${UNRESOLVABLE}/page`);

      assert.equal(resolved.ok, false);
      if (!resolved.ok) {
        assert.equal(resolved.error.code, "E_FETCH_BLOCKED");
      }

      // The fetcher reaches the same verdict on a target handed to it directly, so
      // the two halves of the chain agree about a name with no address.
      const fetched = await deps.fetcher.fetch(targetFor(UNRESOLVABLE));

      assert.equal(fetched.ok, false);
      if (!fetched.ok) {
        assert.equal(fetched.error.code, "E_FETCH_BLOCKED");
      }
    },
    30_000,
  );

  it(
    "takes a collector without changing what it hands back",
    async () => {
      const recorded = createLiveRetrieval({ apiKey: "not-a-real-key", collector: createCassetteCollector() });
      const plain = createLiveRetrieval({ apiKey: "not-a-real-key" });

      // Recording wedges nothing but the search transport, so the fetch answer is
      // the same object shape either way.
      const withCollector = await recorded.fetcher.fetch(targetFor(UNRESOLVABLE));
      const without = await plain.fetcher.fetch(targetFor(UNRESOLVABLE));

      assert.equal(withCollector.ok, without.ok);

      if (!withCollector.ok && !without.ok) {
        assert.equal(withCollector.error.code, without.error.code);
      }
    },
    30_000,
  );
});
