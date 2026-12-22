import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";

/**
 * Fetching one page, as a seam the fetcher can be replaced at.
 *
 * The port is deliberately narrow: it answers "give me this URL's body" and
 * nothing about whether the page is allowed, how big it may be, or what
 * encoding it is in. Those are gates in `application`, which is why the whole
 * policy can be tested without a socket and why a replay has to implement one
 * method rather than five decisions.
 *
 * What an adapter owes the caller, beyond returning a body:
 *
 * - dial only the addresses in `FetchTarget.addresses`, never re-resolving — a
 *   name that answers twice is the whole DNS rebinding trick;
 * - check the peer after connecting (`assertPeerMatches`) and refuse if the
 *   socket landed somewhere else;
 * - follow redirects only through the same address checks, one hop at a time,
 *   and hand back the final hop;
 * - remove `Content-Encoding` itself and stream the decoded bytes — the caller
 *   counts what it actually has to hold, so an adapter that buffers the whole
 *   body before decompressing has already lost the argument;
 * - stop the stream when the signal aborts, throwing or ending, whichever is
 *   cheaper for the transport.
 */

/** A URL whose scheme, port and addresses were already judged dialable. */
export interface FetchTarget {
  readonly url: string;
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
  /** The addresses that were validated. The socket must land on one of these. */
  readonly addresses: readonly string[];
}

export interface FetchOptions {
  readonly signal?: AbortSignal;
}

export interface FetchResponse {
  /**
   * Where the bytes actually came from: the final hop after any redirects.
   * Document identity is built from this, not from the URL that was asked for,
   * or a chain of redirects would file the content under a page that has none
   * of it.
   */
  readonly url: string;
  /** The status of the final hop. Redirects are the adapter's business. */
  readonly status: number;
  /** Lower-cased header names; a header that repeats is joined with ", ". */
  readonly headers: Readonly<Record<string, string>>;
  /** Body chunks with `Content-Encoding` already removed. */
  readonly body: AsyncIterable<Uint8Array>;
  /**
   * Releases the connection without reading the rest. Idempotent, and required
   * whenever the caller stops early — a gate that refuses a page still has a
   * socket behind it. Consuming `body` to its end is the other way to release.
   */
  discard(): void;
}

export interface FetchPort {
  fetch(target: FetchTarget, options?: FetchOptions): Promise<Result<FetchResponse, AppError>>;
}
