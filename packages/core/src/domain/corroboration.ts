/**
 * How much reading is enough to stand behind an answer.
 *
 * A run that quotes eight passages out of one page has read one page; that is a
 * summary of a single source, not a corroborated answer. So breadth is stated as
 * a floor on both counts at once — enough evidence, spread over enough documents
 * — and left as one pure decision that the Support Gate and the eval set can both
 * ask.
 */

export interface CorroborationRequirement {
  /** How many passages an answer needs behind it. */
  readonly minEvidence: number;
  /** How many distinct pages they must come from. */
  readonly minDocuments: number;
}

/** Eight passages over at least three pages: two or three quotes each, from separate sources. */
export const CORROBORATION: CorroborationRequirement = { minEvidence: 8, minDocuments: 3 };

/** What the evidence in hand buys, and what is still missing. */
export interface Corroboration {
  readonly evidence: number;
  readonly documents: number;
  readonly met: boolean;
  /** How many more passages are needed; `0` when the count is satisfied. */
  readonly shortEvidence: number;
  /** How many more pages are needed; `0` when the spread is satisfied. */
  readonly shortDocuments: number;
}

/**
 * Anything that knows which document it came from — `Evidence`, `PassageDraft`
 * plus its page, a row read out of the store. The shape is structural so the
 * caller does not have to hand over a whole store record just to be counted.
 */
export interface DocumentedItem {
  readonly documentId: string;
}

export function corroborationOf(
  items: readonly DocumentedItem[],
  requirement: CorroborationRequirement = CORROBORATION,
): Corroboration {
  const evidence = items.length;
  const documents = new Set(items.map((item) => item.documentId)).size;
  const shortEvidence = Math.max(0, requirement.minEvidence - evidence);
  const shortDocuments = Math.max(0, requirement.minDocuments - documents);

  return {
    evidence,
    documents,
    met: shortEvidence === 0 && shortDocuments === 0,
    shortEvidence,
    shortDocuments,
  };
}
