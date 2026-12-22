import { AppError, appError } from "../domain/errors.js";
import { sniffCharset } from "../domain/charset.js";
import { isFetchable, parseMediaType } from "../domain/media-type.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { FetchPort, FetchResponse, FetchTarget } from "../ports/fetch.js";
import { readCappedBody } from "./read-capped-body.js";

/**
 * Fetching one page and applying every gate that does not need a network to
 * decide: the media type must be prose, the body must fit under a ceiling, the
 * bytes must be decoded with the encoding the page declares, and the whole
 * exchange must finish inside a deadline.
 *
 * The adapter only transports bytes; everything that decides whether those
 * bytes are a Document happens here, once, for every adapter and every replay.
 */

/** A page that passed the gates, ready for extraction. */
export interface FetchedPage {
  readonly url: string;
  readonly status: number;
  /** `type/subtype` of what arrived, which is one of the fetchable types. */
  readonly mediaType: string;
  /** The encoding the bytes were decoded with, after sniffing. */
  readonly charset: string;
  readonly text: string;
  /** Decoded size in bytes, which is what the cap was charged against. */
  readonly bytes: number;
}

export interface FetchPolicy {
  /** The whole exchange, not just the headers: a server that dribbles dies here. */
  readonly timeoutMs?: number;
  /** Decompressed size. Five megabytes of prose is a long article. */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export const DEFAULT_FETCH_POLICY: Required<Pick<FetchPolicy, "timeoutMs" | "maxBytes">> = {
  timeoutMs: 15_000,
  maxBytes: 5 * 1024 * 1024,
};

function cancelled(url: string): AppError {
  return appError("E_CANCELLED", "the fetch was cancelled", { reason: "cancelled", target: url });
}

function timedOut(url: string, timeoutMs: number): AppError {
  return appError("E_FETCH_TIMEOUT", `the page did not arrive within ${String(timeoutMs)}ms`, {
    reason: "timeout",
    timeout_ms: String(timeoutMs),
    target: url,
  });
}

function unsupported(url: string, declared: string | null): AppError {
  const seen = declared ?? "missing";

  return appError("E_FETCH_BLOCKED", `the response is ${seen}, not a page`, {
    reason: "unsupported_type",
    content_type: seen,
    target: url,
  });
}

/**
 * An error page is not a page. The port follows redirects, so anything outside
 * 2xx means either the origin refused or the adapter gave up on a hop; in both
 * cases the body is the origin's complaint, not a Document.
 */
function notOk(url: string, status: number): AppError {
  return appError("E_FETCH_FAILED", `the origin answered ${String(status)}`, {
    reason: "http_error",
    status: String(status),
    target: url,
  });
}

/** Every failure leaves here with the URL it was about, so a skip can be recorded. */
function labelled(error: AppError, url: string): AppError {
  // A hop that refused a redirect already named the URL it refused; the URL we
  // started from is the less useful half of that sentence.
  if (error.details?.["target"] !== undefined) {
    return error;
  }

  return appError(error.code, error.message, { ...error.details, target: url });
}

/**
 * `TextDecoder` refuses labels it does not know with a throw, and a page that
 * names a made-up encoding is still a page: fall back to utf-8 rather than
 * turning a bad declaration into a failed fetch.
 */
function decode(bytes: Uint8Array, label: string): { text: string; charset: string } {
  try {
    return { text: new TextDecoder(label).decode(bytes), charset: label };
  } catch {
    return { text: new TextDecoder("utf-8").decode(bytes), charset: "utf-8" };
  }
}

async function readPage(
  response: FetchResponse,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Result<FetchedPage, AppError>> {
  // The final hop, not the URL we were given: what the bytes are is decided by
  // where they came from.
  const url = response.url;
  const declared = parseMediaType(response.headers["content-type"]);

  if (response.status < 200 || response.status >= 300) {
    response.discard();

    return err(notOk(url, response.status));
  }

  if (declared === null || !isFetchable(declared.essence)) {
    response.discard();

    return err(unsupported(url, declared === null ? null : declared.essence));
  }

  const body = await readCappedBody(response.body, { maxBytes, signal });

  if (!body.ok) {
    response.discard();

    return err(body.error);
  }

  const { text, charset } = decode(body.value.bytes, sniffCharset(body.value.bytes, declared.charset));

  return ok({
    url,
    status: response.status,
    mediaType: declared.essence,
    charset,
    text,
    bytes: body.value.bytes.byteLength,
  });
}

/**
 * One page, or the failure that stopped it being one.
 *
 * The deadline covers the whole exchange — connect, headers, and every body
 * chunk — because a server that sends a byte a second forever is the timeout's
 * actual job. A cancellation from the caller and a deadline both abort the same
 * controller; which one it was is remembered, so the run can tell "I stopped
 * this" from "this was too slow".
 */
export async function fetchPage(
  port: FetchPort,
  target: FetchTarget,
  policy: FetchPolicy = {},
): Promise<Result<FetchedPage, AppError>> {
  const timeoutMs = policy.timeoutMs ?? DEFAULT_FETCH_POLICY.timeoutMs;
  const maxBytes = policy.maxBytes ?? DEFAULT_FETCH_POLICY.maxBytes;
  const caller = policy.signal;

  if (caller?.aborted === true) {
    return err(cancelled(target.url));
  }

  const controller = new AbortController();
  let expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    controller.abort();
  }, timeoutMs);
  const stop = (): void => controller.abort();

  caller?.addEventListener("abort", stop);

  /** Decides what an abort, a refusal and a bug each turn into. */
  const settle = <T>(result: Result<T, AppError>): Result<T, AppError> => {
    if (result.ok) {
      return result;
    }

    if (expired) {
      return err(timedOut(target.url, timeoutMs));
    }

    if (caller?.aborted === true) {
      return err(cancelled(target.url));
    }

    return err(labelled(result.error, target.url));
  };

  try {
    let response: Result<FetchResponse, AppError>;

    try {
      response = await port.fetch(target, { signal: controller.signal });
    } catch (cause) {
      // An adapter that throws is broken, but a broken adapter must not take
      // the run down with a rejected promise nothing is expecting.
      const detail = cause instanceof Error ? cause.message : String(cause);

      return err(
        new AppError("E_FETCH_FAILED", `the fetch adapter threw: ${detail}`, {
          details: { reason: "transport_error", target: target.url },
          cause,
        }),
      );
    }

    const settled = settle(response);

    if (!settled.ok) {
      return settled;
    }

    let page: Result<FetchedPage, AppError>;

    try {
      page = await readPage(settled.value, maxBytes, controller.signal);
    } catch (cause) {
      // The body stream failed while being read: a reset connection, a broken
      // gzip member. Nothing was read out of it, so it is released here rather
      // than left half-open for the caller to forget about.
      settled.value.discard();
      const detail = cause instanceof Error ? cause.message : String(cause);

      page = err(
        new AppError("E_FETCH_FAILED", `the body could not be read: ${detail}`, {
          details: { reason: "transport_error", target: target.url },
          cause,
        }),
      );
    }

    return settle(page);
  } finally {
    clearTimeout(deadline);
    caller?.removeEventListener("abort", stop);
  }
}
