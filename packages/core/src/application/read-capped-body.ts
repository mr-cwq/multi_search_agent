import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

/**
 * Reading a body with a ceiling, while it arrives.
 *
 * The point is that the ceiling is enforced on the way in: the bytes are
 * counted as chunks land and the read stops the moment the count goes over, so
 * a 90 KB gzip that expands to gigabytes costs a few megabytes of memory and
 * one killed socket rather than an out-of-memory. Buffering first and measuring
 * after would measure the bomb, not stop it.
 */

export interface CappedBody {
  readonly bytes: Uint8Array;
  /** Bytes the source handed out, which is what the cap was charged against. */
  readonly pulled: number;
}

export interface CapLimits {
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

function tooLarge(limit: number, read: number): AppError {
  return appError("E_FETCH_TOO_LARGE", `the body passed ${String(limit)} bytes`, {
    reason: "too_large",
    limit: String(limit),
    read: String(read),
  });
}

function cancelled(): AppError {
  return appError("E_CANCELLED", "the read was cancelled", { reason: "cancelled" });
}

/**
 * The signal is checked before every chunk and once more after the stream ends:
 * a source that stops early because it was aborted must not look like a short
 * page, or a truncated document would be stored as a whole one.
 */
export async function readCappedBody(
  body: AsyncIterable<Uint8Array>,
  limits: CapLimits,
): Promise<Result<CappedBody, AppError>> {
  const chunks: Uint8Array[] = [];
  let pulled = 0;

  for await (const chunk of body) {
    if (limits.signal?.aborted === true) {
      return err(cancelled());
    }

    pulled += chunk.byteLength;

    if (pulled > limits.maxBytes) {
      return err(tooLarge(limits.maxBytes, pulled));
    }

    chunks.push(chunk);
  }

  if (limits.signal?.aborted === true) {
    return err(cancelled());
  }

  const bytes = new Uint8Array(pulled);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return ok({ bytes, pulled });
}
