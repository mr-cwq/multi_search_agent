import type { AppError } from "../../domain/errors.js";
import { canonicalizeUrl, makeEvidenceId, normalizeQuote } from "../../domain/identity.js";
import { ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";

import { sha256Hex } from "./hash.js";

/**
 * The identity helpers with a real digest behind them. The rules live in
 * `domain/identity.ts`; this file only answers "which hash", so a test can pin
 * the rules with a fake one and pin the digest with a published vector.
 */

/** The digest of the canonical form: two spellings of one URL share a `url_hash`. */
export function urlHash(raw: string): Result<string, AppError> {
  const canonical = canonicalizeUrl(raw);

  return canonical.ok ? ok(sha256Hex(canonical.value)) : canonical;
}

/** The digest of the quote as stored, whitespace collapsed. */
export function quoteHash(quote: string): string {
  return sha256Hex(normalizeQuote(quote));
}

/** `ev_…` for one passage; the URL is canonicalised and the quote normalised first. */
export function newEvidenceId(raw: string, offset: number, quote: string): Result<string, AppError> {
  const canonical = canonicalizeUrl(raw);

  return canonical.ok
    ? ok(makeEvidenceId(canonical.value, offset, normalizeQuote(quote), sha256Hex))
    : canonical;
}
