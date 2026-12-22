import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { err } from "./result.js";
import type { Result } from "./result.js";

/**
 * The identity of a page and of a passage inside it: what "the same URL" means,
 * and what makes one quote a different piece of evidence from another.
 *
 * Everything here is a pure string decision — no clock, no network, and no
 * hashing. The digest is injected by an adapter, because `node:crypto` is a
 * tool of the outside world and the domain may not reach for one.
 */

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/** Parameters that track a visitor rather than select a resource. */
const TRACKING_PARAMS = new Set(["gclid", "fbclid", "msclkid", "igshid", "yclid"]);
const TRACKING_PREFIXES = ["utm_"];

const ID_PREFIX = "ev_";
const ID_LENGTH = 12;

function isTracking(name: string): boolean {
  const lower = name.toLowerCase();

  return (
    TRACKING_PARAMS.has(lower) || TRACKING_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

function reject(raw: string, reason: string): AppError {
  return appError("E_INPUT_INVALID_VALUE", `${reason}: ${raw}`, { url: raw });
}

function comparePairs(left: readonly [string, string], right: readonly [string, string]): number {
  if (left[0] !== right[0]) {
    return left[0] < right[0] ? -1 : 1;
  }
  if (left[1] !== right[1]) {
    return left[1] < right[1] ? -1 : 1;
  }

  return 0;
}

/** A bare origin keeps its `/`; every other path loses its trailing slashes. */
function normalisePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/u, "");

  return trimmed === "" ? "/" : trimmed;
}

/**
 * Folds a URL down to the form a server would answer identically: scheme and
 * host lowercased, the default port gone, the fragment dropped, tracking
 * parameters removed, the query sorted, trailing slashes collapsed.
 *
 * `www.` is *not* stripped: it is a different host, and merging the two would
 * attribute one site's words to another.
 */
export function canonicalizeUrl(raw: string): Result<string, AppError> {
  let parsed: URL;

  try {
    parsed = new URL(raw);
  } catch {
    return err(reject(raw, "not an absolute URL"));
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return err(reject(raw, `unsupported scheme ${parsed.protocol}`));
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return err(reject(raw, "credentials in the URL"));
  }

  const kept = [...parsed.searchParams.entries()].filter(([name]) => !isTracking(name));
  kept.sort(comparePairs);
  const search = new URLSearchParams(kept).toString();

  const canonical = `${parsed.protocol}//${parsed.host}${normalisePath(parsed.pathname)}`;

  return { ok: true, value: search === "" ? canonical : `${canonical}?${search}` };
}

/** Collapses the whitespace an HTML walk drags in, so two readings compare equal. */
export function normalizeQuote(quote: string): string {
  return quote.replace(/\s+/gu, " ").trim();
}

/**
 * The three parts that make one passage unique to one page: where it came from,
 * where it starts, and what it says. Newline-separated so no part can be
 * confused with a neighbour's.
 */
export function evidenceIdInput(canonicalUrl: string, offset: number, quote: string): string {
  return `${canonicalUrl}\n${String(offset)}\n${quote}`;
}

const DOCUMENT_PREFIX = "doc_";

/**
 * `doc_` plus the first 12 hex of a document's `urlHash`. Derived rather than
 * minted, so two processes that fetch the same URL agree on which document that
 * URL is without having to ask the store first.
 */
export function makeDocumentId(urlHash: string): string {
  return `${DOCUMENT_PREFIX}${urlHash.slice(0, ID_LENGTH)}`;
}

/** `ev_` plus the first 12 hex characters of the digest of {@link evidenceIdInput}. */
export function makeEvidenceId(
  canonicalUrl: string,
  offset: number,
  quote: string,
  hash: (text: string) => string,
): string {
  const digest = hash(evidenceIdInput(canonicalUrl, offset, quote));

  return `${ID_PREFIX}${digest.slice(0, ID_LENGTH)}`;
}
