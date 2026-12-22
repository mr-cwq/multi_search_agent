import type { AppError } from "../domain/errors.js";
import type { Document, Evidence, PageIngest, PassageDraft, StoredPage } from "../domain/evidence.js";
import type { Result } from "../domain/result.js";

/**
 * The persistence port for what a report cites. Its contract is what
 * `test/support/evidence-store-contract.ts` asserts, and it must hold for every
 * adapter — the memory one today, SQLite next.
 *
 * The rules an adapter owes its callers:
 *
 * - **One URL is one document.** Identity is the digest of the canonical URL, so
 *   two spellings of one page (tracking parameters, default port, trailing
 *   slash) are the same document. The first fetch decides the text and the fetch
 *   time; a later fetch of the same URL never rewrites them, it reports
 *   `created: false` and says whether the page has changed under it
 *   (`textDiffers`). Offsets must mean one thing forever.
 * - **Evidence is anchored, not remembered.** A passage is stored only if its
 *   quote sits verbatim at its offset in the stored text. A quote that is merely
 *   similar is refused with `E_INPUT_INVALID_VALUE` and
 *   `details.reason = "quote_not_at_offset"`, so a mis-sliced extraction cannot
 *   become a citation.
 * - **One passage, one record.** `(documentId, offset, quoteHash)` is unique.
 *   `storePage` writes passages only on the ingest that creates the document, so
 *   re-fetching a page never duplicates them; `appendEvidence` writes one
 *   passage to an existing document, and a passage already stored there is a
 *   conflict rather than a silent second copy.
 * - **Reads are frozen.** What a caller reads back cannot be used to edit the
 *   store; the same rule the run log follows.
 * - **Failures are values.** `E_STORE_NOT_FOUND` for an unknown document or
 *   passage, `E_STORE_CONFLICT` for a write that contradicts what is stored,
 *   `E_STORE_BUSY` when the write lock could not be had in time,
 *   `E_INPUT_INVALID_VALUE` for a page or passage that cannot be stored at all.
 * - **A page is one unit.** `storePage` writes the document and all of its
 *   passages or none of them: a document you can cite must not exist half-filled.
 */
export interface EvidenceStore {
  /**
   * Stores one page and the passages read out of it. The document and its
   * passages are written together, or not at all. Storing a URL that is already
   * stored writes nothing and answers with what is stored.
   */
  storePage(page: PageIngest): Result<StoredPage, AppError>;

  /** Appends one passage to an already stored document. A passage already stored is a conflict. */
  appendEvidence(documentId: string, draft: PassageDraft): Result<Evidence, AppError>;

  /** The document itself, text included: what an offset is measured in. */
  getDocument(documentId: string): Result<Document, AppError>;

  /** The document for a URL in any spelling; null when that URL was never stored. */
  findDocumentByUrl(rawUrl: string): Result<Document | null, AppError>;

  /** One passage by id: how a citation is resolved. */
  getEvidence(evidenceId: string): Result<Evidence, AppError>;

  /** Every passage of one document, ordered by offset then id. */
  listEvidence(documentId: string): Result<readonly Evidence[], AppError>;

  /**
   * Runs `work` as one unit: everything it wrote is kept when it returns ok and
   * discarded when it returns an error or throws. `work` must be synchronous —
   * an awaiting body would let other writes interleave with the unit.
   */
  transaction<T>(work: () => Result<T, AppError>): Result<T, AppError>;
}
