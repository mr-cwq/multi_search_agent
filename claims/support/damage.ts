import { appError, err, ok } from "@msa/core";
import type { AppError, Document, Evidence, EvidenceStore, Result } from "@msa/core";

/**
 * A store whose *data* is wrong, so the gate can be asked about a store fault
 * without a broken code path.
 *
 * The ticket's rule: fixtures damage data, never the thing under test. So this is a
 * decorator over a real store — the gate still receives an `EvidenceStore`, still
 * resolves through the production wiring in the verify step, and still decides what
 * a moved offset means. All this module does is say the wrong thing about a row, the
 * way a bad migration would.
 */
export interface Damage {
  /** Evidence ids whose stored offset reads one past where the passage really sits. */
  readonly shifted?: readonly string[];
  /** Evidence whose page text can no longer be read; the passage row itself survives. */
  readonly textGone?: readonly string[];
}

/**
 * Wraps a store so the named rows answer as damaged data would.
 *
 * Every method delegates; the two that matter are `getEvidence`, which reports the
 * shifted offset, and `getDocument`, which reports a page as unstored when the case
 * named a passage on it. The reads a case does not damage stay as they were, so
 * "only the named row is wrong" is a property of the fixture rather than a claim each
 * case has to remember to check.
 */
export function damage(store: EvidenceStore, harm: Damage): EvidenceStore {
  const shifted = new Set(harm.shifted ?? []);
  const lostPages = pagesOf(store, harm.textGone ?? []);

  return {
    storePage: (page) => store.storePage(page),
    appendEvidence: (documentId, draft) => store.appendEvidence(documentId, draft),
    getDocument: (documentId): Result<Document, AppError> =>
      lostPages.has(documentId)
        ? err(appError("E_STORE_NOT_FOUND", `${documentId} is not stored`))
        : store.getDocument(documentId),
    findDocumentByUrl: (rawUrl) => store.findDocumentByUrl(rawUrl),
    getEvidence: (evidenceId): Result<Evidence, AppError> => {
      const found = store.getEvidence(evidenceId);
      if (!found.ok || !shifted.has(evidenceId)) {
        return found;
      }

      return ok({ ...found.value, offset: found.value.offset + 1 });
    },
    listEvidence: (documentId) => store.listEvidence(documentId),
    transaction: (work) => store.transaction(work),
  };
}

/** The pages the named passages sit on: a row survives its page, a page does not survive its deletion. */
function pagesOf(store: EvidenceStore, evidenceIds: readonly string[]): ReadonlySet<string> {
  const pages = new Set<string>();

  for (const evidenceId of evidenceIds) {
    const found = store.getEvidence(evidenceId);
    if (found.ok) {
      pages.add(found.value.documentId);
    }
  }

  return pages;
}
