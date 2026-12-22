import type { AppError } from "./errors.js";
import { appError } from "./errors.js";
import type { Document, Evidence, PageIngest, PassageDraft } from "./evidence.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";

/**
 * What makes a passage *addressable*, as opposed to merely saved: it starts at
 * its offset in the text of a document the store holds. Every rule here is a
 * pure function of the two things a checker can see — the stored text and the
 * passage — so the memory and the SQLite adapter refuse exactly the same writes
 * for exactly the same reasons, and a reader can re-run the same check on what
 * it reads back.
 */

const BAD_PASSAGE = "E_INPUT_INVALID_VALUE" as const;

function refuse(reason: string, what: string, details: Record<string, string> = {}): AppError {
  return appError(BAD_PASSAGE, what, { reason, ...details });
}

function isCount(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

/**
 * True when `quote` sits exactly at `offset` in `text`. The comparison is
 * verbatim on purpose: the offset is a coordinate in *this* text, and a quote
 * that only matches after being rewritten is not anchored, it is remembered.
 */
export function isAnchored(text: string, offset: number, quote: string): boolean {
  if (!isCount(offset) || offset > text.length) {
    return false;
  }

  return text.slice(offset, offset + quote.length) === quote;
}

/** The facts a page must carry before it is worth storing; null when it may be stored. */
export function checkPage(page: Pick<PageIngest, "text" | "htmlHash" | "bytes" | "fetchedAt">): AppError | null {
  if (page.text === "") {
    return refuse("empty_text", "a document with no text cannot anchor a quote");
  }
  if (page.htmlHash === "") {
    return refuse("missing_html_hash", "a document must say which HTML it was read from");
  }
  if (!isCount(page.bytes)) {
    return refuse("bad_byte_count", `bytes must be a whole number, not ${String(page.bytes)}`, {
      bytes: String(page.bytes),
    });
  }
  if (!isCount(page.fetchedAt)) {
    return refuse("bad_fetch_time", `fetchedAt must be a whole number, not ${String(page.fetchedAt)}`, {
      fetchedAt: String(page.fetchedAt),
    });
  }

  return null;
}

/** The rule a passage must satisfy to be stored against `text`; null when it may be stored. */
export function checkPassage(text: string, documentId: string, draft: PassageDraft): AppError | null {
  if (draft.id === "") {
    return refuse("missing_id", "a passage needs an id a citation can name", { documentId });
  }
  if (draft.quote === "") {
    return refuse("empty_quote", "a passage with no words is not evidence", {
      documentId,
      evidenceId: draft.id,
    });
  }
  if (!isCount(draft.offset)) {
    return refuse(
      "bad_offset",
      `offset must be a whole, non-negative number, not ${String(draft.offset)}`,
      { documentId, evidenceId: draft.id, offset: String(draft.offset) },
    );
  }
  if (draft.publishedAt !== null && !isCount(draft.publishedAt)) {
    return refuse(
      "bad_publication_time",
      `publishedAt must be a whole, non-negative number or null, not ${String(draft.publishedAt)}`,
      { documentId, evidenceId: draft.id },
    );
  }
  if (!isAnchored(text, draft.offset, draft.quote)) {
    return refuse(
      "quote_not_at_offset",
      `the quote of ${draft.id} does not start at offset ${String(draft.offset)} of ${documentId}`,
      { documentId, evidenceId: draft.id, offset: String(draft.offset) },
    );
  }

  return null;
}

/** The reading order of one page's passages: where they start, then how they are named. */
export function inOffsetOrder(evidence: readonly Evidence[]): readonly Evidence[] {
  return [...evidence].sort((left, right) => {
    if (left.offset !== right.offset) {
      return left.offset - right.offset;
    }

    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

/**
 * The passage as it is stored: the draft, checked against the document, plus the
 * facts only the document owns. `contentHash` is computed here rather than taken
 * from the caller, so it can never describe a text the offset was not read from.
 */
export function acceptPassage(
  document: Document,
  draft: PassageDraft,
  hash: (text: string) => string,
): Result<Evidence, AppError> {
  const refused = checkPassage(document.text, document.id, draft);
  if (refused !== null) {
    return err(refused);
  }

  return ok({
    id: draft.id,
    documentId: document.id,
    url: document.url,
    quote: draft.quote,
    offset: draft.offset,
    contentHash: hash(document.text),
    publishedAt: draft.publishedAt,
    fetchedAt: document.fetchedAt,
  });
}
