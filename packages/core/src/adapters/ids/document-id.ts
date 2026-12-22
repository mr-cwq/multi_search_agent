import type { AppError } from "../../domain/errors.js";
import { canonicalizeUrl, makeDocumentId } from "../../domain/identity.js";
import { ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";

import { sha256Hex } from "./hash.js";

/**
 * The three facts that make a fetched URL a document: the canonical spelling,
 * the digest that decides uniqueness, and the id derived from it. A caller that
 * needs the id before it stores the page (to build a citation, to log a target)
 * asks this instead of guessing.
 */

export interface DocumentIdentity {
  readonly id: string;
  readonly url: string;
  readonly urlHash: string;
}

export function documentIdentity(rawUrl: string): Result<DocumentIdentity, AppError> {
  const canonical = canonicalizeUrl(rawUrl);
  if (!canonical.ok) {
    return canonical;
  }

  const urlHash = sha256Hex(canonical.value);

  return ok({ id: makeDocumentId(urlHash), url: canonical.value, urlHash });
}
