import { chunkBlocks, composeBlocks } from "../domain/chunk.js";
import type { ChunkPolicy } from "../domain/chunk.js";
import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { makeEvidenceId } from "../domain/identity.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { PassageDraft } from "../domain/evidence.js";
import type { PageExtractor } from "../ports/extract.js";
import type { FetchedPage } from "./fetch-page.js";

/**
 * A fetched page turned into what the evidence store takes: the document's text,
 * where that text came from, and the passages that can be quoted from it.
 *
 * The order is the point. Extraction decides what the prose is; composition
 * decides the text those passages will be offsets into; chunking cuts that text,
 * so every offset is a coordinate in the text the store will file. Doing any of
 * those steps elsewhere — cutting before composing, or letting a caller pass its
 * own text — would produce quotes that no longer sit where they claim to.
 *
 * This is the last step that has not yet touched a store: it needs no network, no
 * clock and no database, only a hash for the passage ids, which is why it is a
 * function of its inputs and testable without any of them.
 */

export interface IngestDeps {
  readonly extractor: PageExtractor;
  /** SHA-256 in production; a stub in tests that only care about identity shape. */
  readonly hash: (text: string) => string;
}

export interface IngestedPage {
  readonly url: string;
  readonly title: string | null;
  /** The document text: the article's paragraphs, separated by a blank line. */
  readonly text: string;
  /** The digest of the HTML the text was read from, for the store's "did the page change" check. */
  readonly htmlHash: string;
  readonly charset: string;
  readonly bytes: number;
  readonly passages: readonly PassageDraft[];
}

/** A page with no quotable prose is a skip, and says so in the fetch vocabulary. */
function noArticle(url: string, charset: string): AppError {
  return appError("E_FETCH_BLOCKED", "the page has no prose worth quoting", {
    reason: "no_article",
    charset,
    target: url,
  });
}

/**
 * One page, or the reason there is nothing to store from it.
 *
 * `publishedAt` is left `null` here: the date comes from the search hit that made
 * this URL worth fetching, and a page that declares its own date is not trusted
 * to have told the truth about it. The caller that knows the hit fills it in.
 */
export function ingestPage(
  page: FetchedPage,
  deps: IngestDeps,
  policy: ChunkPolicy = {},
): Result<IngestedPage, AppError> {
  const article = deps.extractor.extract({ url: page.url, html: page.text });

  if (article === null) {
    return err(noArticle(page.url, page.charset));
  }

  const composed = composeBlocks(article.blocks);
  const spans = chunkBlocks(composed, policy);

  if (spans.length === 0) {
    return err(noArticle(page.url, page.charset));
  }

  const passages: PassageDraft[] = spans.map((span) => ({
    id: makeEvidenceId(page.url, span.offset, span.quote, deps.hash),
    quote: span.quote,
    offset: span.offset,
    publishedAt: null,
  }));

  return ok({
    url: page.url,
    title: article.title,
    text: composed.text,
    htmlHash: deps.hash(page.text),
    charset: page.charset,
    bytes: page.bytes,
    passages,
  });
}
