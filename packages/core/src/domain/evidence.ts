/**
 * What "citable" is made of. A {@link Document} is one page as it was fetched —
 * the text offsets are anchored in — and an {@link Evidence} is one passage
 * inside it, with the page's facts copied onto it so a reader can check the
 * quote without going back to the store for the document.
 *
 * Every fact here is either something the caller observed (the text, the offset,
 * the quote, when the page said it was published, when it was fetched) or
 * something the store derived from those observations (`id`, `urlHash`,
 * `contentHash`). Nothing is invented, and nothing is a judgement.
 */

export interface Document {
  /** `doc_` plus the first 12 hex of `urlHash`: one URL can only ever mint one id. */
  readonly id: string;
  /** Canonical URL, as {@link canonicalizeUrl} folds it. */
  readonly url: string;
  /** The digest of the canonical URL; the unique key of a document. */
  readonly urlHash: string;
  /** The page's text, verbatim: the coordinate system every offset refers to. */
  readonly text: string;
  /** The digest of the raw HTML the text was read out of. */
  readonly htmlHash: string;
  /** How many bytes of HTML were read to produce the text. */
  readonly bytes: number;
  /** When the page was fetched, from the caller's clock. */
  readonly fetchedAt: number;
}

/** One passage read out of a page, before the store attaches the page's facts. */
export interface PassageDraft {
  /** Caller-minted (`ev_…`); the store never invents one, so a caller can cite it. */
  readonly id: string;
  /** The passage, verbatim, as it sits in the document text. */
  readonly quote: string;
  /** Where the quote starts in the document text. */
  readonly offset: number;
  /** What the source said about publication, or null when it said nothing usable. */
  readonly publishedAt: number | null;
}

/** One fetch of one page, plus the passages read out of it. */
export interface PageIngest {
  /** The URL as it was fetched; folded to canonical form by the store. */
  readonly url: string;
  readonly text: string;
  readonly htmlHash: string;
  readonly bytes: number;
  readonly fetchedAt: number;
  readonly evidence: readonly PassageDraft[];
}

export interface Evidence {
  readonly id: string;
  /** The document the quote was read from; the offset means nothing without it. */
  readonly documentId: string;
  /** The document's canonical URL, copied so a citation can be printed alone. */
  readonly url: string;
  readonly quote: string;
  /** Character offset of the quote inside the document text. */
  readonly offset: number;
  /** The digest of the document text: which reading of the page this quote came from. */
  readonly contentHash: string;
  readonly publishedAt: number | null;
  /** The document's fetch time: evidence is as fresh as the page it was read from. */
  readonly fetchedAt: number;
}

/** What {@link EvidenceStore.storePage} answers: the page, its passages, and what it did. */
export interface StoredPage {
  readonly document: Document;
  /** The passages the store holds for this document, in offset order. */
  readonly evidence: readonly Evidence[];
  /** False when the URL was already stored: a document is written once. */
  readonly created: boolean;
  /** True when an already-stored URL came back with different text; the first text won. */
  readonly textDiffers: boolean;
}

export interface Claim {
  readonly id: string;
  readonly text: string;
}

/** The edge Claim → Evidence. A Claim with no incoming Citation is unsupported. */
export interface Citation {
  readonly id: string;
  readonly claimId: string;
  readonly evidenceId: string;
}
