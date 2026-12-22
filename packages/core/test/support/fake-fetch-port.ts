import type { Result } from "../../src/domain/result.js";
import { appError } from "../../src/domain/errors.js";
import type { AppError } from "../../src/domain/errors.js";
import { err, ok } from "../../src/domain/result.js";
import type {
  FetchOptions,
  FetchPort,
  FetchResponse,
  FetchTarget,
} from "../../src/ports/fetch.js";

/**
 * A FetchPort driven by a script instead of a socket.
 *
 * It exists so the gates can be exercised without a network, and so a case can
 * assert on what the fetch *cost*: how many bytes the source was made to hand
 * out before the reader stopped, and whether the connection was released. A
 * fake that only returned canned bodies would let a gate that reads everything
 * before measuring pass the suite.
 */

export type Script =
  | {
      readonly kind: "page";
      readonly mediaType: string | null;
      readonly chunks: readonly Uint8Array[];
      readonly status?: number;
    }
  | {
      readonly kind: "repeat";
      readonly mediaType: string | null;
      readonly chunk: Uint8Array;
      readonly times: number;
    }
  /** Sends nothing and never ends, the way a server that stopped talking does. */
  | { readonly kind: "hang" };

export interface FakeFetchPort extends FetchPort {
  /** Bytes handed out by every source in this fake, so far. */
  pulled(): number;
  /** Responses the caller released without reading to the end. */
  discarded(): number;
  /** Paths asked for, in order. */
  requested(): readonly string[];
}

function cancel(): AppError {
  return appError("E_CANCELLED", "the fetch was cancelled", { reason: "cancelled" });
}

/** Resolves only when the caller gives up, with the failure an abort implies. */
function never(signal: AbortSignal | undefined): Promise<AppError> {
  return new Promise<AppError>((resolve) => {
    if (signal?.aborted === true) {
      resolve(cancel());

      return;
    }

    signal?.addEventListener("abort", () => resolve(cancel()), { once: true });
  });
}

export function createFakeFetchPort(scripts: Readonly<Record<string, Script>>): FakeFetchPort {
  let pulled = 0;
  let discarded = 0;
  const requested: string[] = [];

  const fetchOne = async (
    target: FetchTarget,
    options: FetchOptions = {},
  ): Promise<Result<FetchResponse, AppError>> => {
    const path = new URL(target.url).pathname;
    requested.push(path);

    const script = scripts[path];

    if (script === undefined) {
      return err(appError("E_FETCH_FAILED", `no script for ${path}`, { reason: "http_error" }));
    }

    if (script.kind === "hang") {
      return err(await never(options.signal));
    }

    let released = false;

    const headers: Record<string, string> =
      script.mediaType === null ? {} : { "content-type": script.mediaType };

    const page = script.kind === "page" ? script : null;
    const repeated = script.kind === "repeat" ? script : null;

    async function* body(): AsyncGenerator<Uint8Array> {
      const count = page !== null ? page.chunks.length : (repeated?.times ?? 0);

      for (let index = 0; index < count; index += 1) {
        // A chunk costs a turn of the event loop, the way a socket's does.
        await Promise.resolve();

        if (released || options.signal?.aborted === true) {
          return;
        }

        const chunk = page !== null ? page.chunks[index] : repeated?.chunk;

        if (chunk === undefined) {
          return;
        }

        pulled += chunk.byteLength;
        yield chunk;
      }
    }

    return ok({
      url: target.url,
      status: script.kind === "page" ? (script.status ?? 200) : 200,
      headers,
      body: body(),
      discard() {
        if (!released) {
          released = true;
          discarded += 1;
        }
      },
    });
  };

  return {
    fetch: fetchOne,
    pulled: () => pulled,
    discarded: () => discarded,
    requested: () => [...requested],
  };
}
