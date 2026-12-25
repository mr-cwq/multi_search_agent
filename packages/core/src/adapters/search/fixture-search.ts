import type { AppError } from "../../domain/errors.js";
import { err } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { SearchHit } from "../../domain/search-hit.js";
import type { SearchOptions, SearchPort } from "../../ports/search.js";

import { loadSearchExchanges } from "../cassette/store.js";
import { createCassetteSearchPort } from "../cassette/transports.js";
import { DEFAULT_BRAVE_ENDPOINT } from "./brave-search.js";

/**
 * The search leg answered from a recorded cassette directory (S4-09).
 *
 * It is not a second adapter and not a second format: the directory is the one
 * `msa eval record` writes, its `search.json` holds the provider's own bodies, and
 * the replay goes through the *same* Brave adapter that production uses. Which means
 * a fixture run exercises the mapping from a provider's field names to `SearchHit`
 * — the one place a provider change actually breaks something — instead of a
 * hand-built hit list that agrees with whatever the adapter does today.
 *
 * The directory is read on the first query, not at construction. A port is built
 * from config, and "the config names a directory that is not there" is a query that
 * failed, not a process that cannot start: `Result` is how this port reports, and
 * throwing out of a factory would be a second way.
 */
export interface FixtureSearchOptions {
  /** The cassette directory: the one `msa eval record --out` wrote. */
  readonly dir: string;
  /** The address this source claims, so a circuit is kept per source. Defaults to the provider's. */
  readonly endpoint?: string;
}

export function createFixtureSearchPort(options: FixtureSearchOptions): SearchPort {
  const endpoint = options.endpoint ?? DEFAULT_BRAVE_ENDPOINT;
  let replayed: SearchPort | null = null;

  return {
    identity: { source: "fixture", endpoint },

    search: (query: string, searchOptions: SearchOptions = {}): Promise<Result<readonly SearchHit[], AppError>> => {
      if (replayed === null) {
        const exchanges = loadSearchExchanges(options.dir);

        if (!exchanges.ok) {
          return Promise.resolve(err(exchanges.error));
        }

        replayed = createCassetteSearchPort({
          // A search-only recording: no question, no pages. The replay reads the
          // exchanges and nothing else, so the fields it does not use stay empty
          // rather than being invented.
          question: "",
          recordedAt: 0,
          exchanges: exchanges.value,
          pages: [],
          missing: [],
        });
      }

      return replayed.search(query, searchOptions);
    },
  };
}
