import { request as openRequest } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";

import { appError } from "../../src/domain/errors.js";
import type { AppError } from "../../src/domain/errors.js";
import { err, ok } from "../../src/domain/result.js";
import type { Result } from "../../src/domain/result.js";
import type { FetchOptions, FetchPort, FetchResponse, FetchTarget } from "../../src/ports/fetch.js";

/**
 * A FetchPort over `node:http`, used by the fixture cases.
 *
 * It is the second implementation of the port on purpose: the contract has to
 * hold for something that really connects, decompresses and can be cut off. It
 * is not the production adapter — that is undici, and it arrives with the
 * per-hop address checks this one does not need on loopback.
 */

export interface CountingFetchPort extends FetchPort {
  /** Decoded bytes handed to the caller so far. */
  pulled(): number;
  /** Responses released without being read to the end. */
  discarded(): number;
}

function headerRecord(response: IncomingMessage): Record<string, string> {
  const record: Record<string, string> = {};

  for (const [name, value] of Object.entries(response.headers)) {
    if (value === undefined) {
      continue;
    }

    record[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }

  return record;
}

function transportFailure(message: string, cause: unknown): AppError {
  const detail = cause instanceof Error ? cause.message : String(cause);

  return appError("E_FETCH_FAILED", `${message}: ${detail}`, { reason: "transport_error" });
}

function open(
  target: FetchTarget,
  options: FetchOptions,
): Promise<Result<{ response: IncomingMessage; request: ClientRequest }, AppError>> {
  return new Promise((resolve) => {
    const url = new URL(target.url);
    const socketHost = target.addresses[0] ?? target.host;

    const request = openRequest(
      {
        host: socketHost,
        port: target.port,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { host: target.host, "accept-encoding": "gzip, deflate", connection: "close" },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      (response) => resolve(ok({ response, request })),
    );

    request.on("error", (cause) => {
      if (options.signal?.aborted === true) {
        resolve(err(appError("E_CANCELLED", "the fetch was cancelled", { reason: "cancelled" })));

        return;
      }

      resolve(err(transportFailure(`request to ${target.url} failed`, cause)));
    });

    request.end();
  });
}

function decode(response: IncomingMessage): Readable {
  const encoding = (response.headers["content-encoding"] ?? "").toLowerCase();

  switch (encoding) {
    case "gzip":
      return response.pipe(createGunzip());
    case "deflate":
      return response.pipe(createInflate());
    case "br":
      return response.pipe(createBrotliDecompress());
    default:
      return response;
  }
}

export function createHttpFetchPort(): CountingFetchPort {
  let pulled = 0;
  let discarded = 0;

  const fetchOne = async (
    target: FetchTarget,
    options: FetchOptions = {},
  ): Promise<Result<FetchResponse, AppError>> => {
    const opened = await open(target, options);

    if (!opened.ok) {
      return opened;
    }

    const { response, request } = opened.value;
    const source = decode(response);
    let closed = false;
    let counted = false;

    const close = (): void => {
      if (closed) {
        return;
      }

      closed = true;
      source.destroy();
      response.destroy();
      request.destroy();
    };

    const discard = (): void => {
      if (!counted) {
        counted = true;
        discarded += 1;
      }

      close();
    };

    async function* body(): AsyncGenerator<Uint8Array> {
      try {
        for await (const chunk of source as unknown as AsyncIterable<Buffer>) {
          if (closed) {
            return;
          }

          pulled += chunk.byteLength;
          yield chunk;
        }
      } finally {
        close();
      }
    }

    return ok({
      url: target.url,
      status: response.statusCode ?? 0,
      headers: headerRecord(response),
      body: body(),
      discard,
    });
  };

  return {
    fetch: fetchOne,
    pulled: () => pulled,
    discarded: () => discarded,
  };
}
