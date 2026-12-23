import type { FetchSkipReason } from "./fetch-skip.js";
/**
 * When two pages are the same reading under two URLs.
 *
 * The comparison is on 5-character shingles of the normalized text and a Jaccard
 * ratio: a repost with a different navigation bar, a different byline or an extra
 * paragraph still comes out well above 0.8, while two articles on the same topic
 * by different people land far below it.
 *
 * Five *characters* rather than five words, because a word split silently fails
 * on Chinese: a sentence with no spaces is one token, so every Chinese page would
 * shingle to a handful of tokens and any two of them would look identical. A
 * character window has no such blind spot and needs no tokenizer.
 */

export const NEAR_DUPLICATE = {
  /** How long a window is. Five characters is about one English word. */
  shingleSize: 5,
  /** Jaccard at or above this reads as "the same article". */
  threshold: 0.8,
} as const;

/** The set of windows of one text: what two documents are compared on. */
export type Shingles = ReadonlySet<string>;

/** Case and whitespace are formatting, not content, and a repost reshuffles both. */
export function normalizeForShingles(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, " ").trim();
}

/**
 * Windows of one text, `size` characters wide.
 *
 * A width that is not a positive whole number is a caller's mistake, not a
 * document's, and this layer does not throw: it clamps the width the way
 * `rewriteQuestion` clamps a query count, so a bad policy costs precision and
 * never a run.
 */
export function shinglesOf(text: string, size: number = NEAR_DUPLICATE.shingleSize): Shingles {
  const width = Number.isFinite(size) ? Math.max(1, Math.trunc(size)) : NEAR_DUPLICATE.shingleSize;
  const normal = normalizeForShingles(text);
  const shingles = new Set<string>();

  if (normal.length < width) {
    // Shorter than one window: the text is its own single shingle, and two of
    // them are equal only when the texts are.
    if (normal !== "") {
      shingles.add(normal);
    }

    return shingles;
  }

  for (let start = 0; start + width <= normal.length; start += 1) {
    shingles.add(normal.slice(start, start + width));
  }

  return shingles;
}

/**
 * Jaccard: shared windows over all windows either side has.
 *
 * Two empty texts are identical (both have nothing, and nothing differs); one
 * empty text is not similar to anything.
 */
export function similarityOf(left: Shingles, right: Shingles): number {
  if (left.size === 0 || right.size === 0) {
    return left.size === right.size ? 1 : 0;
  }

  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let shared = 0;

  for (const shingle of small) {
    if (large.has(shingle)) {
      shared += 1;
    }
  }

  return shared / (left.size + right.size - shared);
}

export function isNearDuplicate(
  left: Shingles,
  right: Shingles,
  threshold: number = NEAR_DUPLICATE.threshold,
): boolean {
  return similarityOf(left, right) >= threshold;
}

/** Why a page was not stored even though it was fetched and read. Part of the skip ledger. */
export const NEAR_DUPLICATE_REASON: FetchSkipReason = "near_duplicate";

/**
 * What the skip ledger says about a dropped page.
 *
 * One sentence naming both URLs and the measured overlap, because a reviewer's first
 * question about a dropped repost is "dropped against what, and by how much".
 */
export function nearDuplicateDetail(url: string, twin: string, similarity: number): string {
  return `${url} reads as the same article as ${twin} (${similarity.toFixed(2)} shingle overlap)`;
}
