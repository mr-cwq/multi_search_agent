import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createLiveRetrieval } from "../src/adapters/wiring/live-retrieval.js";
import { createCassetteSearchPort } from "../src/adapters/cassette/transports.js";
import type { FetchTarget } from "../src/ports/fetch.js";
import type { SearchPort } from "../src/ports/search.js";

/**
 * The live composition, asserted at the one seam that needs no credentials.
 *
 * Three callers share this function, and what they all depend on is that the
 * chain they get is the production one: a name goes through the machine's DNS, a
 * name that does not resolve comes back as a skip the run can report, and nothing
 * on the way throws. Since S4-09 the search leg is handed in rather than built
 * here, so a cassette replay is a sufficient stand-in — a name that does not
 * resolve means no socket is opened, and these cases stay offline and keyless.
 */

const UNRESOLVABLE = "nothing-resolves-here.invalid";

/**
 * A search that answers one hit for anything. The composition is not being asked
 * about the search here, only about what it does with whatever it was given.
 */
const SILENT_SEARCH: SearchPort = {
  identity: { source: "fixture", endpoint: "https://example.test/search" },
  search: () => Promise.resolve({ ok: true, value: [] }),
};

function targetFor(host: string): FetchTarget {
  return { url: `https://${host}/page`, scheme: "https", host, port: 443, addresses: [] };
}

describe("the live retrieval composition", () => {
  it(
    "reports an unresolvable host as a skip instead of a crash",
    async () => {
      const deps = createLiveRetrieval({ search: SILENT_SEARCH });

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

  it("carries the search port it was given, unchanged", () => {
    // S4-09: the source is decided by `createSearchFromConfig` and this file must
    // not second-guess it. The identity has to survive intact, because that is
    // what a circuit and a metric label are keyed on.
    const recorded = createCassetteSearchPort({
      question: "q",
      recordedAt: 0,
      exchanges: [],
      pages: [],
      missing: [],
    });

    const deps = createLiveRetrieval({ search: recorded });

    assert.equal(deps.search, recorded);
    assert.equal(deps.search.identity, recorded.identity);
  });
});
