import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";
import type { SearchHit } from "../domain/search-hit.js";

/**
 * The web, asked one question at a time.
 *
 * A search provider is a vendor, and its wire format is the vendor's business:
 * what leaves an adapter is the same four fields whichever engine answered — the
 * shape of a hit belongs to the domain ({@link SearchHit}), the act of asking
 * belongs here. Nothing a Source returns is trusted, and a hit's URL still has
 * to survive the fetch gates before anything is read.
 */

export interface SearchOptions {
  /** How many hits to ask for; the provider may return fewer. */
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

/**
 * Which engine is being asked, and at which address.
 *
 * A run keeps a circuit per pair, so the key has to be the pair: two endpoints of
 * one vendor are two ways to be down, and a proxy that is refusing says nothing
 * about the origin behind it. Optional, because a port is free to be a function
 * (a replay, a fixture) with no address at all — and a source that cannot name
 * itself is a source whose failures are counted per query instead of per source.
 */
export interface SearchIdentity {
  /** The vendor: `brave`, and whatever a second adapter calls itself. */
  readonly source: string;
  /** The absolute URL the adapter dials, which is what a proxy changes. */
  readonly endpoint: string;
}

export interface SearchPort {
  /**
   * One query, zero or more hits, or the failure that stopped the search.
   *
   * An empty array is a successful search that found nothing — not an error.
   * Failures are the transport's own vocabulary: `E_SEARCH_TIMEOUT` when the
   * provider did not answer in time, `E_SEARCH_QUOTA` when it refused because
   * the plan is spent, and `E_SEARCH_FAILED` for everything else a provider can
   * get wrong (a 5xx, a rejected key, a body that is not the JSON it promised).
   */
  search(query: string, options?: SearchOptions): Promise<Result<readonly SearchHit[], AppError>>;

  /** Who this port is. Absent for a fixture, which has no address to be down at. */
  readonly identity?: SearchIdentity | undefined;
}
