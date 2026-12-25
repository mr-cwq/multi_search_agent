import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import { SEARCH_FIXTURE_ENV, searchKeyOf } from "../../contracts/config.js";
import type { Config, SearchSource } from "../../contracts/config.js";
import type { CassetteCollector } from "../../application/cassette.js";
import type { SearchPort } from "../../ports/search.js";

import { recordingJsonFetch } from "../cassette/transports.js";
import { braveJsonFetch, createBraveSearchPort, DEFAULT_BRAVE_ENDPOINT } from "../search/brave-search.js";
import type { JsonFetch } from "../search/brave-search.js";
import { createFixtureSearchPort } from "../search/fixture-search.js";

/**
 * Which search port a config asks for (S4-09), decided by a registry.
 *
 * The registry is the ticket's shape and it earns its keep at the moment a third
 * source is proposed: `Record<SearchSource, SearchFactory>` makes an unhandled
 * source a compile error, where a chain of `if`s would make it a silent fall-through
 * to the provider. That failure mode — asking for a source and quietly searching
 * another one — is the one this whole step exists to remove.
 *
 * The transport seam exists for the case that must prove the swap without a socket,
 * and for the recorder: `collector` given means every provider exchange is also
 * written into a cassette, which is how `msa eval record` works. A fixture has
 * nothing to record and ignores it.
 */
export interface SearchWiring {
  /** The transport, when the caller has one (a recording tee, or a case with no socket). */
  readonly json?: JsonFetch;
  /** When given, provider exchanges are also collected into a cassette. */
  readonly collector?: CassetteCollector;
}

/**
 * Which URL the search dials: the environment's, or the provider's own.
 *
 * A function rather than a `??` at each call site, so "what happens when nobody
 * says" has one answer and a test can ask for it without reading the wiring. It
 * lives here rather than beside the live retrieval because that is now its only
 * caller — the source is chosen here, so the address that source dials is decided
 * here too.
 */
export function searchEndpointOf(config: { readonly searchEndpoint: string | null }): string {
  return config.searchEndpoint ?? DEFAULT_BRAVE_ENDPOINT;
}

type SearchFactory = (config: Config, wiring: SearchWiring) => Result<SearchPort, AppError>;

/** The provider: a key to dial with, the endpoint to dial, and the transport. */
function providerSearch(config: Config, wiring: SearchWiring): Result<SearchPort, AppError> {
  const key = searchKeyOf(config);
  if (!key.ok) {
    return key;
  }

  const transport = wiring.json ?? braveJsonFetch;
  const json = wiring.collector === undefined ? transport : recordingJsonFetch(transport, wiring.collector);

  return ok(
    createBraveSearchPort({
      apiKey: key.value,
      endpoint: searchEndpointOf(config),
      json,
    }),
  );
}

/**
 * The fixture: a directory to replay. It takes no wiring, and the narrower
 * signature is assignable to `SearchFactory` — one parameter fewer is still a
 * function of that shape, and pretending it reads a transport would be a lie in a
 * factory table whose whole job is to be read.
 */
function fixtureSearch(config: Config): Result<SearchPort, AppError> {
  if (config.searchFixture === null) {
    return err(
      appError("E_INPUT_INVALID", `the fixture search needs a cassette directory: set ${SEARCH_FIXTURE_ENV}`, {
        reason: "missing_setting",
        env: SEARCH_FIXTURE_ENV,
      }),
    );
  }

  return ok(
    createFixtureSearchPort({
      dir: config.searchFixture,
      endpoint: searchEndpointOf(config),
    }),
  );
}

/**
 * Every source this build knows, and the one thing each needs. The value type is
 * keyed on `SearchSource`, so this table cannot fall behind the closed set.
 */
const SEARCH_FACTORIES: Readonly<Record<SearchSource, SearchFactory>> = {
  brave: providerSearch,
  fixture: fixtureSearch,
};

export function createSearchFromConfig(config: Config, wiring: SearchWiring = {}): Result<SearchPort, AppError> {
  return SEARCH_FACTORIES[config.searchSource](config, wiring);
}
