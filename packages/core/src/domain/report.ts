import type { Evidence } from "./evidence.js";
import type { DegradeReason } from "./run-event.js";
import type { Usage } from "./usage.js";

/**
 * The run's product: a draft report, structured rather than a string with a
 * ledger beside it.
 *
 * Three decisions live here.
 *
 * **`sections` is the anchor.** The support gate checks a report sentence by
 * sentence (S3), and a sentence can only be checked if it belongs to a section
 * that knows its own heading. `body` is therefore *derived* — {@link bodyOf} is
 * the only way it is built, and a report whose body disagrees with its sections
 * is not a report this code can produce.
 *
 * **The evidence budget is a character count, not a token count.** A prompt's
 * price is a token count, which only the provider knows; a retrieval's output is
 * characters, which this code knows exactly. 24k characters is what fits a
 * report call with room for its answer (see {@link REPORT_EVIDENCE_CHARS}).
 *
 * **A thin report is still a report.** When the budget cannot pay for a model
 * call, the product is a checklist — every document's URL and its first 200
 * characters — and the metadata says why (ADR-0013). The one thing this file
 * refuses to produce is an empty report: no evidence is `E_NO_EVIDENCE`, not a
 * draft with nothing in it.
 */

/**
 * How many characters of evidence one report call may see. Chosen so the prompt
 * stays inside a single call at the price the reserve was computed from: 24k
 * characters is roughly 8k tokens of context in either language, which leaves the
 * answer its own room.
 */
export const REPORT_EVIDENCE_CHARS = 24_000;

/**
 * How many sections an answer may have. The plan asks for two to five; a model
 * that merges two of them or splits one is not wrong, so the floor is one and the
 * ceiling is wide enough not to argue.
 */
export const REPORT_BOUNDS = { minSections: 1, maxSections: 8 } as const;

/**
 * How many passages one document may contribute. A page that yielded twenty
 * quotable passages is one source; three of them carry its point without letting
 * a single page fill the budget that breadth is measured against.
 */
export const EVIDENCE_PER_DOCUMENT = 3;

/** How much of a document a checklist draft quotes when there is no money for prose. */
export const CHECKLIST_SNIPPET_CHARS = 200;

/** One heading and its prose. `title` is what the outline asked for. */
export interface ReportSection {
  readonly title: string;
  readonly body: string;
}

/**
 * What the report says about its own making. Every field is a fact the log
 * already holds, restated where a reader of the report can see it without a
 * second tool: how many rounds ran, which pages were cited, what was given up,
 * what the report cost and at which prices.
 */
export interface ReportMetadata {
  readonly rounds: number;
  /** Distinct document URLs the kept evidence came from, in report order. */
  readonly sources: readonly string[];
  /** Every way this run narrowed what it promised (ADR-0012), in the order recorded. */
  readonly degraded: readonly DegradeReason[];
  /** What the report call itself cost, priced once (ADR-0009). */
  readonly usage: Usage;
  /** `usage.microUsd` as a decimal string — the only place money becomes one. */
  readonly costUsd: string;
  readonly pricingVersion: string;
  readonly model: string;
}

export interface DraftReport {
  readonly title: string;
  readonly sections: readonly ReportSection[];
  /** Built by {@link bodyOf} from `sections`; never assembled independently. */
  readonly body: string;
  readonly metadata: ReportMetadata;
}

/** How a passage is cited: the page it came from and where in that page it sits. */
export function citationOf(evidence: Pick<Evidence, "url" | "offset">): string {
  return `[${evidence.url}#${String(evidence.offset)}]`;
}

/** The markdown a section renders to. The `##` is the heading level the body uses. */
export function bodyOf(sections: readonly ReportSection[]): string {
  return sections
    .map((section) => `## ${section.title}\n\n${section.body.trim()}`)
    .join("\n\n");
}

/**
 * Builds the product, so `body` cannot drift from `sections`: the one constructor
 * every producer (the model's answer, the checklist fallback) goes through.
 */
export function draftReportOf(
  title: string,
  sections: readonly ReportSection[],
  metadata: ReportMetadata,
): DraftReport {
  return { title, sections: [...sections], body: bodyOf(sections), metadata };
}

/** What {@link selectForReport} kept, and what it had to leave behind. */
export interface ReportSelection {
  readonly kept: readonly Evidence[];
  /** Distinct document ids the kept passages came from, in the order they first appear. */
  readonly documents: readonly string[];
  /** Distinct document URLs, in the same order: the citation list of the report. */
  readonly sources: readonly string[];
  /** How many characters of evidence the kept passages make. */
  readonly chars: number;
  /**
   * True when the character budget cut evidence. Not set by the per-document cap:
   * three passages a page is how the prompt is written, while running out of 24k
   * characters is the run giving something up.
   */
  readonly truncated: boolean;
  /** How many passages the report does not use, whichever rule excluded them. */
  readonly dropped: number;
}

/** One passage as the prompt sees it: its citation, then its words. */
export function evidenceLine(evidence: Evidence): string {
  return `${citationOf(evidence)} ${evidence.quote}`;
}

/** One document and its passages, as the prompt and the checklist both want them. */
export interface DocumentPassages {
  readonly documentId: string;
  readonly url: string;
  readonly passages: readonly Evidence[];
}
/**
 * Groups by document, keeping each document's passages in offset order.
 * Documents come back in the order they were first read, so two identical
 * evidence sets produce identical prompts.
 */
export function documentsOf(evidence: readonly Evidence[]): readonly DocumentPassages[] {
  const order: string[] = [];
  const groups = new Map<string, Evidence[]>();

  for (const passage of evidence) {
    const held = groups.get(passage.documentId);
    if (held === undefined) {
      order.push(passage.documentId);
      groups.set(passage.documentId, [passage]);
    } else {
      held.push(passage);
    }
  }

  return order.map((documentId) => {
    const passages = [...(groups.get(documentId) ?? [])].sort(
      (left, right) => left.offset - right.offset || left.id.localeCompare(right.id),
    );

    return { documentId, url: passages[0]?.url ?? "", passages };
  });
}

/**
 * What a report may read: at most {@link EVIDENCE_PER_DOCUMENT} passages per
 * document, documents ordered by how many passages they offer (breadth first),
 * all of it inside {@link REPORT_EVIDENCE_CHARS}.
 *
 * The order is the corroboration order on purpose: a report that spends its 24k
 * characters on the two pages that had the most to say is quoting breadth, while
 * one that spends them on the first page until it runs out is quoting one
 * opinion at length.
 *
 * Cutting is by whole passages, never mid-sentence: a citation whose quote is
 * truncated points at text the page does not contain, which is exactly the
 * mis-slice the evidence store refuses at write time.
 */
export function selectForReport(
  evidence: readonly Evidence[],
  chars: number = REPORT_EVIDENCE_CHARS,
): ReportSelection {
  const groups = documentsOf(evidence);
  // Breadth first, then the order they were read: a stable sort, because a
  // report's citations should not depend on `Array.prototype.sort`'s stability
  // promise alone.
  const ranked = groups
    .map((group, index) => ({ group, index }))
    .sort((left, right) => right.group.passages.length - left.group.passages.length || left.index - right.index)
    .map((entry) => entry.group);

  const kept: Evidence[] = [];
  const documents: string[] = [];
  const sources: string[] = [];
  let used = 0;

  for (const group of ranked) {
    const take = group.passages.slice(0, EVIDENCE_PER_DOCUMENT);
    for (const passage of take) {
      const cost = evidenceLine(passage).length + 1;

      if (used + cost > chars) {
        return {
          kept,
          documents,
          sources,
          chars: used,
          truncated: true,
          dropped: evidence.length - kept.length,
        };
      }

      kept.push(passage);
      used += cost;
    }

    if (take.length > 0) {
      documents.push(group.documentId);
      sources.push(group.url);
    }
  }

  return {
    kept,
    documents,
    sources,
    chars: used,
    truncated: false,
    dropped: evidence.length - kept.length,
  };
}

/** What a checklist draft says about one document: where it is, and how it starts. */
export function checklistSection(document: DocumentPassages, snippetChars = CHECKLIST_SNIPPET_CHARS): ReportSection {
  const first = document.passages[0];

  return {
    title: document.url,
    body: first === undefined ? "" : `${first.quote.slice(0, snippetChars)} ${citationOf(first)}`.trim(),
  };
}
