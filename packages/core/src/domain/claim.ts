/**
 * A claim: one sentence a reader could check, and the evidence it rests on.
 *
 * S3 replaced prose with claims for one reason — a paragraph cannot be judged.
 * "SQLite's FTS5 ranks with bm25" is either supported by a passage the run read or
 * it is not; "the following section discusses ranking" is not a statement at all.
 * The gate therefore needs the sentence, and it needs to know which passages the
 * model pointed at when it wrote that sentence.
 *
 * **Two numbers, and they are different spaces.** A claim in the *draft* cites
 * **block numbers**: `[1]`, `[3]` — the lines of the evidence block the model was
 * shown, 1-based, exactly as they appeared in the prompt. A claim in the *report*
 * cites **citation numbers**: `[1]`, `[2]` — the report's own reference list, in
 * the order the report first cites each piece of evidence. The gate is the only
 * thing that turns one into the other, because only it can resolve a block number
 * to an evidence id and decide whether that evidence is still there.
 *
 * Why block numbers rather than `ev_…` ids in the prompt: an id is twelve hex
 * characters a model transcribes by eye, and one wrong character turns a real
 * citation into `missing_evidence`; a line number is one digit. The id stays the
 * key — it is what the gate resolves against the store — but it is not what the
 * model has to copy.
 */

/**
 * Which rules a claim had to survive to reach the report. Stored in the report's
 * metadata, and part of the synthesize step's identity, so a report produced under
 * one gate is never mistaken for one produced under another (ADR-0021).
 */
export const GATE_VERSION = 1;

/**
 * Why a claim did not survive. Three of these say something about the evidence;
 * the fourth says something about the claim.
 *
 * `offset_mismatch` has exactly one source since citations became block numbers:
 * the store contradicting itself — a passage written at offset 40 that no longer
 * sits at offset 40. It is therefore both a rejection reason and a storage
 * integrity alarm (ADR-0020).
 */
export const UNSUPPORTED_REASONS = [
  "no_citation",
  "missing_evidence",
  "offset_mismatch",
  "source_gone",
] as const;

export type UnsupportedReason = (typeof UNSUPPORTED_REASONS)[number];

/** A claim as the model wrote it: one sentence, and the block lines it rests on. */
export interface ClaimDraft {
  readonly text: string;
  /** 1-based line numbers of the evidence block; `[]` is allowed and is the gate's business. */
  readonly cites: readonly number[];
}

/** A claim as the report publishes it. `id` is minted in reading order, `c1` upward. */
export interface Claim {
  readonly id: string;
  readonly text: string;
  /** 1-based numbers into the report's `citations`. Never empty in a published claim. */
  readonly citations: readonly number[];
}

/**
 * One resolved citation: what a reader needs to go and check the claim.
 *
 * `reachable` is `null` in S3 on purpose — nothing probes a URL, so nothing knows
 * whether it still answers. The field exists so that a later version can fill it
 * in without changing the shape, and so that `null` here reads as "not asked"
 * rather than "asked and failed" (ADR-0020).
 */
export interface Citation {
  /** The number the reader sees, 1-based, first-cited first. */
  readonly n: number;
  readonly evidenceId: string;
  readonly documentId: string;
  readonly url: string;
  readonly offset: number;
  readonly quote: string;
  readonly reachable: boolean | null;
}

/** A claim the gate refused, kept in the report so the refusal is auditable. */
export interface UnsupportedClaim {
  readonly text: string;
  readonly reason: UnsupportedReason;
  /**
   * The block lines the claim offered, verbatim. They are numbers rather than
   * evidence ids because a rejected citation may never have resolved to an id at
   * all — see {@link UnsupportedReason}.
   */
  readonly cites: readonly number[];
  /** The heading the claim was written under, so a reader can find its neighbourhood. */
  readonly section: string;
}

/** What the report says about its own support, in numbers a dashboard can read. */
export interface ReportStats {
  /** Claims the gate kept: what the report actually asserts. */
  readonly claimsTotal: number;
  readonly unsupportedTotal: number;
  /**
   * Offered citations that resolved, over offered citations. `1` when no claim
   * offered one: nothing was asked of the store, so nothing failed it — and a ratio
   * of `0` there would read as a report nobody could check rather than one with
   * nothing to check.
   */
  readonly citationResolveRatio: number;
  /** Every reason, always all four keys, so a graph does not gain and lose series. */
  readonly byReason: Readonly<Record<UnsupportedReason, number>>;
}

/** `c1`, `c2`, … — the claim's name in reading order, never reused within a report. */
export function claimIdOf(ordinal: number): string {
  return `c${String(ordinal)}`;
}

/** The report's reference list, as a numbering: which evidence, and which number each claim shows. */
export interface Numbering {
  /** Distinct evidence ids in first-cited order; `ids[n - 1]` is citation `n`. */
  readonly ids: readonly string[];
  /** The same shape as the input: for each claim, the numbers its citations became. */
  readonly numbers: readonly (readonly number[])[];
}

/**
 * Numbers the evidence a report cites: one number per piece of evidence, assigned
 * in the order the report first reaches for it, shared by every claim that cites
 * it. Evidence nobody cites never enters the list, so it cannot be numbered — a
 * reference list is what the report used, not what it read.
 *
 * Pure and total: the same claims always produce the same numbering, which is what
 * makes a stored report and a re-rendered one agree.
 */
export function numberCitations(perClaim: readonly (readonly string[])[]): Numbering {
  const ids: string[] = [];
  const assigned = new Map<string, number>();

  const numbers = perClaim.map((cites) =>
    cites.map((evidenceId) => {
      const held = assigned.get(evidenceId);
      if (held !== undefined) {
        return held;
      }

      ids.push(evidenceId);
      const number = ids.length;
      assigned.set(evidenceId, number);

      return number;
    }),
  );

  return { ids, numbers };
}

/** Counts rejected claims by reason, with every reason present even at zero. */
export function byReasonOf(unsupported: readonly UnsupportedClaim[]): Readonly<Record<UnsupportedReason, number>> {
  const counts: Record<UnsupportedReason, number> = {
    no_citation: 0,
    missing_evidence: 0,
    offset_mismatch: 0,
    source_gone: 0,
  };

  for (const entry of unsupported) {
    counts[entry.reason] += 1;
  }

  return counts;
}
