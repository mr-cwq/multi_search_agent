import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";
import type { LookupFunction } from "node:net";

import { Agent, request } from "undici";
import type { Dispatcher } from "undici";

import { assertPeerMatches, normalizeAddress } from "../../domain/address.js";
import type { AppError } from "../../domain/errors.js";
import { appError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type {
  FetchOptions,
  FetchPort,
  FetchResponse,
  FetchTarget,
} from "../../ports/fetch.js";

/**
 * The production FetchPort: a real socket, with the two rules the port cannot
 * enforce for itself.
 *
 * First, every hop is asked about before it is dialled. undici's `request`
 * never follows a redirect, which is the single-hop client this needs; the
 * loop is ours, so a 302 that points at the metadata service is refused like
 * any other target, with the reason that names the offence.
 *
 * Second, the socket connects to the address that was validated, not to
 * whatever the name resolves to at connect time: the connector gets a `lookup`
 * that knows only the target's address list. That is what closes the DNS
 * rebinding window — there is no second resolution left to win.
 */

export interface UndiciFetchPortOptions {
  /**
   * Validates one URL into a dialable target. Called once per redirect hop;
   * the first target arrives already validated by the caller.
   */
  readonly resolve: (url: string) => Promise<Result<FetchTarget, AppError>>;
  readonly maxRedirects?: number;
  readonly userAgent?: string;
}

export const DEFAULT_MAX_REDIRECTS = 5;

export const DEFAULT_USER_AGENT =
  "multi-search-agent/0.1.0 (+https://github.com/mr-cwq/multi_search_agent)";

function cancelled(): AppError {
  return appError("E_CANCELLED", "the fetch was cancelled", { reason: "cancelled" });
}

function transportFailure(what: string, cause: unknown): AppError {
  const detail = cause instanceof Error ? cause.message : String(cause);

  return appError("E_FETCH_FAILED", `${what}: ${detail}`, { reason: "transport_error" });
}

function redirectLimit(url: string, limit: number): AppError {
  return appError("E_FETCH_BLOCKED", `more than ${String(limit)} redirects`, {
    reason: "redirect_limit",
    limit: String(limit),
    target: url,
  });
}

/** `net`'s lookup contract, answered from the validated list and nothing else. */
function lookupFor(addresses: readonly string[]): LookupFunction {
  const familyOf = (address: string): 4 | 6 => (address.includes(":") ? 6 : 4);
  const wanted = (family: number | "IPv4" | "IPv6" | undefined, actual: 4 | 6): boolean => {
    if (family === undefined) {
      return true;
    }

    if (family === "IPv4") {
      return actual === 4;
    }

    if (family === "IPv6") {
      return actual === 6;
    }

    return family === 0 || family === actual;
  };

  return (hostname, options, callback) => {
    const usable = addresses.filter((address) => wanted(options.family, familyOf(address)));

    if (usable.length === 0) {
      const failure: NodeJS.ErrnoException = new Error(`${hostname} has no validated address`);
      failure.code = "ENOTFOUND";
      callback(failure, []);

      return;
    }

    if (options.all === true) {
      callback(
        null,
        usable.map((address) => ({ address, family: familyOf(address) })),
      );

      return;
    }

    const [first] = usable;

    if (first !== undefined) {
      callback(null, first, familyOf(first));
    }
  };
}

function headerRecord(headers: Dispatcher.ResponseData["headers"]): Record<string, string> {
  const record: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }

    record[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }

  return record;
}

/**
 * undici reports the socket it used in the response's opaque context, but not
 * on every path (a reused connection has none). Null means "already checked
 * when the connection was opened" — and the lookup is the reason it can be.
 */
function peerOf(context: unknown): string | null {
  const socket = (context as { socket?: { remoteAddress?: unknown } } | undefined)?.socket;
  const remote = socket?.remoteAddress;

  return typeof remote === "string" && normalizeAddress(remote) !== null ? remote : null;
}

/** The encodings this adapter can undo. Anything else is unreadable, not "fine". */
const UNDOABLE = new Set(["", "identity", "gzip", "x-gzip", "deflate", "br"]);

/**
 * undici hands back whatever the origin sent. We ask for `identity`, but a
 * server may ignore that, and the cap is counted on decoded bytes — so the
 * decompression happens here, before the caller sees a chunk.
 */
function decoded(source: Readable, encoding: string): Readable {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return source.pipe(createGunzip());
    case "deflate":
      return source.pipe(createInflate());
    case "br":
      return source.pipe(createBrotliDecompress());
    default:
      return source;
  }
}

function encodingOf(headers: Readonly<Record<string, string>>): string {
  return (headers["content-encoding"] ?? "").trim().toLowerCase();
}

interface Hop {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AsyncIterable<Uint8Array>;
  readonly release: () => void;
}

export function createUndiciFetchPort(options: UndiciFetchPortOptions): FetchPort {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;

  const fetchHop = async (
    target: FetchTarget,
    signal: AbortSignal | undefined,
  ): Promise<Result<Hop, AppError>> => {
    const agent = new Agent({
      connect: {
        // The only resolution the socket gets to do: the list we validated.
        lookup: lookupFor(target.addresses),
      },
    });

    let response: Dispatcher.ResponseData;

    try {
      // undici 8's `request` has no redirect options because it never follows
      // a redirect: `maxRedirections: 0` is not a setting here, it is the
      // shape of the call. Every hop is a request we make ourselves.
      response = await request(new URL(target.url), {
        method: "GET",
        dispatcher: agent,
        headers: {
          "user-agent": userAgent,
          accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
          "accept-encoding": "identity",
        },
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (cause) {
      void agent.destroy();

      return err(
        signal?.aborted === true
          ? cancelled()
          : transportFailure(`request to ${target.url} failed`, cause),
      );
    }

    const headers = headerRecord(response.headers);
    const encoding = encodingOf(headers);
    let closed = false;

    if (!UNDOABLE.has(encoding)) {
      // Bytes we cannot decode are bytes we cannot cap: a `br` body read as
      // plain text would pass the size check and reach the parser as noise.
      closed = true;
      response.body.destroy();
      void agent.destroy();

      return err(
        appError("E_FETCH_BLOCKED", `the origin sent a ${encoding} body this client cannot decode`, {
          reason: "unsupported_type",
          encoding,
        }),
      );
    }

    const source = decoded(response.body, encoding);

    const release = (): void => {
      if (closed) {
        return;
      }

      closed = true;
      source.destroy();
      response.body.destroy();
      void agent.destroy();
    };

    const peer = peerOf(response.context);

    if (peer !== null) {
      const matched = assertPeerMatches(target.addresses, peer);

      if (!matched.ok) {
        release();

        return matched;
      }
    }

    async function* chunks(): AsyncGenerator<Uint8Array> {
      try {
        for await (const chunk of source as unknown as AsyncIterable<Buffer>) {
          if (closed) {
            return;
          }

          yield chunk;
        }
      } finally {
        release();
      }
    }

    return ok({ status: response.statusCode, headers, body: chunks(), release });
  };

  const fetchOne = async (
    target: FetchTarget,
    requestOptions: FetchOptions = {},
  ): Promise<Result<FetchResponse, AppError>> => {
    let current = target;
    let redirects = 0;

    for (;;) {
      const hop = await fetchHop(current, requestOptions.signal);

      if (!hop.ok) {
        return hop;
      }

      const { status, headers, body, release } = hop.value;
      const location = headers["location"];

      if (status < 300 || status > 399 || location === undefined) {
        return ok({ url: current.url, status, headers, body, discard: release });
      }

      release();
      redirects += 1;

      if (redirects > maxRedirects) {
        return err(redirectLimit(target.url, maxRedirects));
      }

      const next = await options.resolve(new URL(location, current.url).toString());

      if (!next.ok) {
        // The refusal keeps its own reason: metadata_address, bad_port,
        // bad_scheme, private_address — whatever this hop actually was.
        return next;
      }

      current = next.value;
    }
  };

  return { fetch: fetchOne };
}
