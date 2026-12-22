export interface Evidence {
  readonly id: string;
  readonly url: string;
  readonly quote: string;
  /** Character offset of the quote inside the fetched document. */
  readonly offset: number;
  readonly contentHash: string;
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
