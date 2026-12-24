import type { Citation, ReportStats, UnsupportedClaim, UnsupportedReason } from "./claim.js";
import { byReasonOf, numberCitations } from "./claim.js";
import type { Document, Evidence } from "./evidence.js";
import { isAnchored } from "./passage.js";
import type { CitedClaim, DraftSection, ReportSectionDraft } from "./report.js";

/**
 * The support gate: which claims this system will stand behind, and which it drops.
 *
 * **A pure function of two things it is handed** — the claims the model wrote and a
 * lookup that answers "what is behind this evidence id" — so the same draft judged
 * twice is judged the same, and a test can stage a broken store without a store.
 * Nothing here reads a database, opens a socket or consults a clock; the wiring that
 * can do those things lives in the verify step that calls it.
 *
 * **A claim survives only if every citation it offers resolves.** Not "at least
 * one": a model that names two passages in support of a sentence has asserted that
 * both back it, and a report that keeps the sentence while one of its two supports
 * is missing is quoting a claim more confidently than its author did.
 *
 * **Repeating the offer is not a second citation.** `cites: [2, 2]` names one piece
 * of evidence twice, so it earns one number and one check.
 *
 * The four reasons are not four degrees of the same mistake (ADR-0020):
 * `no_citation` and `missing_evidence` are things a model does, `offset_mismatch`
 * and `source_gone` are the store contradicting itself. They share a channel
 * because a reader wants one list of refusals, and they stay countable apart because
 * the second pair is a bug report rather than a quality metric.
 */

/** What the lookup answers for one evidence id, or `null` when it holds no such row. */
export interface ResolvedEvidence {
  readonly evidence: Evidence;
  /**
   * The page text the passage claims to sit in, or `null` when it can no longer be
   * read. A row that outlived its document is `source_gone`: there is nothing left
   * to check the quote against.
   */
  readonly document: Document | null;
}

/** The capability the gate needs, and nothing more: one id in, one passage out. */
export type ResolveEvidence = (evidenceId: string) => ResolvedEvidence | null;

/** What is being judged: the claims, and the manifest that says what each line was. */
export interface GateInput {
  readonly sections: readonly DraftSection[];
  /** `shown[n - 1]` is the evidence id block line `n` names — the draft's own manifest. */
  readonly shown: readonly string[];
}

/** The judgement: what survived, what did not, and the numbers both are read through. */
export interface GateResult {
  /** Sections in reading order, each with only its surviving claims. A section with none left is dropped. */
  readonly sections: readonly ReportSectionDraft[];
  /** The reference list, one entry per kept evidence, in first-cited order. */
  readonly citations: readonly Citation[];
  readonly unsupported: readonly UnsupportedClaim[];
  readonly stats: ReportStats;
}

/** One verdict on one block line, cached so a line cited by ten claims is read once. */
type Verdict = { readonly held: ResolvedEvidence } | { readonly reason: UnsupportedReason };

/**
 * Reads one block line: does it name evidence the store still holds, in a document
 * whose text still has the quote at the stated offset?
 *
 * A line is a *number the model copied*, so a line outside the block is the model's
 * mistake (`missing_evidence`) — and so is an id the store never had. Everything
 * from there on is the store's: no document text, a document that is not the one the
 * evidence names, a quote that has moved.
 */
function readLine(line: number, input: GateInput, resolve: ResolveEvidence): Verdict {
  const evidenceId = Number.isInteger(line) && line >= 1 ? input.shown[line - 1] : undefined;
  if (evidenceId === undefined) {
    return { reason: "missing_evidence" };
  }

  const held = resolve(evidenceId);
  if (held === null) {
    return { reason: "missing_evidence" };
  }

  if (held.document === null) {
    return { reason: "source_gone" };
  }

  if (held.document.id !== held.evidence.documentId) {
    return { reason: "offset_mismatch" };
  }

  if (!isAnchored(held.document.text, held.evidence.offset, held.evidence.quote)) {
    return { reason: "offset_mismatch" };
  }

  return { held };
}

/** One claim that survived, with the evidence its lines resolved to, deduplicated in offer order. */
interface KeptClaim {
  readonly text: string;
  readonly resolved: readonly Evidence[];
}

/**
 * Judges a draft.
 *
 * Numbering is over kept claims only, in reading order, through the same
 * {@link numberCitations} the report renderer uses: evidence that only a refused
 * claim reached for is not in the reference list, because the report never used it.
 */
export function judgeSupport(input: GateInput, resolve: ResolveEvidence): GateResult {
  const verdicts = new Map<number, Verdict>();
  const verdictOf = (line: number): Verdict => {
    const held = verdicts.get(line);
    if (held !== undefined) {
      return held;
    }

    const verdict = readLine(line, input, resolve);
    verdicts.set(line, verdict);

    return verdict;
  };

  /** One entry per input section, so two sections that share a title are still two. */
  const judged: { readonly title: string; readonly kept: KeptClaim[] }[] = [];
  const unsupported: UnsupportedClaim[] = [];
  let offered = 0;
  let resolvedOffers = 0;

  for (const section of input.sections) {
    const keptHere: KeptClaim[] = [];
    judged.push({ title: section.title, kept: keptHere });

    for (const claim of section.claims) {
      offered += claim.cites.length;

      if (claim.cites.length === 0) {
        unsupported.push({ text: claim.text, reason: "no_citation", cites: [], section: section.title });
        continue;
      }

      // Every citation of a kept claim resolved, and a claim that cited its evidence
      // twice still names one piece of it.
      const anchors: Evidence[] = [];
      let failure: UnsupportedReason | null = null;

      for (const line of claim.cites) {
        const verdict = verdictOf(line);

        if ("held" in verdict) {
          resolvedOffers += 1;
          if (!anchors.some((held) => held.id === verdict.held.evidence.id)) {
            anchors.push(verdict.held.evidence);
          }
        } else if (failure === null) {
          // The first line that fails decides the reason, so the report does not
          // depend on which failure a reader happened to think of first.
          failure = verdict.reason;
        }
      }

      if (failure !== null) {
        unsupported.push({ text: claim.text, reason: failure, cites: [...claim.cites], section: section.title });
        continue;
      }

      keptHere.push({ text: claim.text, resolved: anchors });
    }
  }

  // Reading order, which is the order the report's names and numbers follow.
  const kept = judged.flatMap((section) => section.kept);
  const numbering = numberCitations(kept.map((claim) => claim.resolved.map((held) => held.id)));
  const evidenceById = new Map<string, Evidence>();
  for (const claim of kept) {
    for (const held of claim.resolved) {
      evidenceById.set(held.id, held);
    }
  }

  const citations: Citation[] = [];
  for (const [index, evidenceId] of numbering.ids.entries()) {
    const held = evidenceById.get(evidenceId);
    if (held === undefined) {
      // Unreachable: a number is only minted for an evidence that resolved. Skipping
      // rather than throwing keeps this file free of error paths a caller cannot see.
      continue;
    }

    citations.push({
      n: index + 1,
      evidenceId,
      documentId: held.documentId,
      url: held.url,
      offset: held.offset,
      quote: held.quote,
      // Nothing probes a URL in S3; `null` reads as "not asked" (ADR-0020).
      reachable: null,
    });
  }

  const sections: ReportSectionDraft[] = [];
  let cursor = 0;
  for (const section of judged) {
    const cited: CitedClaim[] = section.kept.map((claim) => {
      const numbers = numbering.numbers[cursor] ?? [];
      cursor += 1;

      return { text: claim.text, citations: numbers };
    });

    // A heading with nothing under it is not a section of the report: the claims it
    // lost are still findable, on their refusals, under the same heading.
    if (cited.length > 0) {
      sections.push({ title: section.title, claims: cited });
    }
  }

  return {
    sections,
    citations,
    unsupported,
    stats: {
      claimsTotal: kept.length,
      unsupportedTotal: unsupported.length,
      // The two counts the ratio is made of, kept apart so a scrape can add them up
      // without dividing: a dashboard cannot recover integers from a float.
      citationOffered: offered,
      citationResolved: resolvedOffers,
      // No citation offered is no citation failed: a report nobody could check is
      // resolved by definition, and refusing to name a ratio would read as worse.
      citationResolveRatio: offered === 0 ? 1 : resolvedOffers / offered,
      byReason: byReasonOf(unsupported),
    },
  };
}
