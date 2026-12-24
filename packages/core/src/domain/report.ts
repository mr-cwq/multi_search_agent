import type { Citation, Claim, ClaimDraft, UnsupportedClaim, UnsupportedReason } from "./claim.js";
import { claimIdOf, UNSUPPORTED_REASONS } from "./claim.js";
import type { ReportStats } from "./claim.js";
import type { AppError } from "./errors.js";
import type { Evidence } from "./evidence.js";
import { ok } from "./result.js";
import type { Result } from "./result.js";
import type { DegradeReason } from "./run-event.js";
import { currentPayload } from "./step-output.js";
import type { StepOutput } from "./step-output.js";
import type { Usage } from "./usage.js";

/**
 * The run's product, in two shapes: the draft the model wrote, and the report the
 * gate vouched for.
 *
 * **The draft records what the model said; the report records what survived.**
 * S3 split them because they answer different questions — "what did the model
 * claim" is only interesting next to "which of those claims can this system
 * stand behind". So the draft is a list of claims and the block lines they cite;
 * the report is the same claims with resolved, numbered citations, plus the ones
 * that were refused and why (ADR-0021).
 *
 * **Markdown is a view, not a shape.** Nothing here stores rendered text: the
 * report is data, {@link markdownOf} is one rendering of it, `GET /runs/:id/report`
 * is another. A stored string would be a second copy of the report that can drift.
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

/** One heading and the claims written under it. */
export interface DraftSection {
  readonly title: string;
  readonly claims: readonly ClaimDraft[];
}

/**
 * What the draft says about its own making. Every field is a fact the log already
 * holds, restated where a reader of the report can see it without a second tool:
 * how many rounds ran, which pages were cited, what was given up, what the report
 * cost and at which prices.
 */
export interface DraftMetadata {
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

/**
 * The synthesize step's artifact: the model's claims, and the manifest of what it
 * was shown.
 *
 * `shown` is the list of evidence ids in block order, so `cites: [2]` means "the
 * second line of the block". Without it a stored draft would be unreadable — the
 * numbers would point at nothing — which is why the block and the manifest are
 * built by one function in the step and stored together.
 */
export interface ClaimDraftReport {
  readonly title: string;
  readonly sections: readonly DraftSection[];
  readonly shown: readonly string[];
  readonly metadata: DraftMetadata;
}

/** The report's metadata: the draft's, plus which gate judged it. */
export interface ReportMetadata extends DraftMetadata {
  readonly gateVersion: number;
}

/** One heading and the claims that survived under it. */
export interface ReportSection {
  readonly title: string;
  readonly claims: readonly Claim[];
}

/** A claim before it is given a name: what the gate hands {@link reportOf}. */
export type CitedClaim = Omit<Claim, "id">;

/** A section before its claims are named. */
export interface ReportSectionDraft {
  readonly title: string;
  readonly claims: readonly CitedClaim[];
}

/**
 * The report: what this system stands behind, and what it refused to.
 *
 * `citations` is the reference list — one entry per piece of evidence any claim
 * cites, numbered in first-cited order. `unsupported` is the audit trail: the
 * claims that were dropped, each with the reason, so a reader can see that the
 * gate refused something rather than that the model had nothing to say.
 */
export interface Report {
  readonly title: string;
  readonly sections: readonly ReportSection[];
  readonly citations: readonly Citation[];
  readonly unsupported: readonly UnsupportedClaim[];
  readonly stats: ReportStats;
  readonly metadata: ReportMetadata;
}

/** How a passage is cited in a reference list: the page, and where in it. */
export function citationOf(evidence: Pick<Evidence, "url" | "offset">): string {
  return `[${evidence.url}#${String(evidence.offset)}]`;
}

/**
 * Builds the draft, so the manifest and the sections are one value: the one
 * constructor every producer (the model's answer, the checklist fallback) uses.
 */
export function draftReportOf(
  title: string,
  sections: readonly DraftSection[],
  shown: readonly string[],
  metadata: DraftMetadata,
): ClaimDraftReport {
  return { title, sections: [...sections], shown: [...shown], metadata };
}

/**
 * Reads a stored artifact as the draft this build writes, or `null` when it is
 * something else.
 *
 * The one reader of that shape: the step uses it to decide whether a finished
 * synthesize actually produced a draft, the report suite uses it to read the
 * draft back, and verify will use it to gate one. Three copies of "is this a
 * draft" would be three chances to disagree about what a draft is.
 */
export function claimDraftOf(payload: unknown): ClaimDraftReport | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }

  const record = payload as { title?: unknown; sections?: unknown; shown?: unknown; metadata?: unknown };
  if (typeof record.title !== "string" || !Array.isArray(record.sections) || !Array.isArray(record.shown)) {
    return null;
  }

  const shown = record.shown.filter((id): id is string => typeof id === "string");
  if (shown.length !== record.shown.length) {
    return null;
  }

  const sections: DraftSection[] = [];
  for (const entry of record.sections) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }

    const section = entry as { title?: unknown; claims?: unknown };
    if (typeof section.title !== "string" || !Array.isArray(section.claims)) {
      return null;
    }

    const claims: ClaimDraft[] = [];
    for (const claim of section.claims) {
      if (typeof claim !== "object" || claim === null) {
        return null;
      }

      const stated = claim as { text?: unknown; cites?: unknown };
      if (typeof stated.text !== "string" || !Array.isArray(stated.cites)) {
        return null;
      }

      const cites = stated.cites.filter((line): line is number => Number.isInteger(line));
      if (cites.length !== stated.cites.length) {
        return null;
      }

      claims.push({ text: stated.text, cites });
    }

    sections.push({ title: section.title, claims });
  }

  const metadata = record.metadata;
  if (typeof metadata !== "object" || metadata === null) {
    return null;
  }

  return { title: record.title, sections, shown, metadata: metadata as unknown as DraftMetadata };
}

/**
 * Builds the report, naming its claims in reading order: `c1`, `c2`, … across
 * sections. The name is derived rather than supplied, so two claims cannot share
 * one and a stored report cannot disagree with its own ids.
 */
export function reportOf(
  title: string,
  sections: readonly ReportSectionDraft[],
  rest: {
    readonly citations: readonly Citation[];
    readonly unsupported: readonly UnsupportedClaim[];
    readonly stats: ReportStats;
    readonly metadata: ReportMetadata;
  },
): Report {
  let ordinal = 0;

  const named = sections.map((section) => ({
    title: section.title,
    claims: section.claims.map((claim) => {
      ordinal += 1;

      return { id: claimIdOf(ordinal), text: claim.text, citations: [...claim.citations] };
    }),
  }));

  return { title, sections: named, ...rest };
}

/**
 * The report a stored output carries, or why this build cannot read that output
 * at all.
 *
 * The version comes first. A row written by a newer build holds whatever shape
 * that build agreed on, and {@link publishedReportOf} is a shape *sniff*: it would
 * happily read the fields that happen to still be there and call the rest absent.
 * That is how a rollback deploy publishes a report with empty metadata instead of
 * saying it cannot read the row — so the version check happens before the sniff,
 * and the answer is `E_STORE_SCHEMA_TOO_NEW` rather than `null`.
 *
 * `null` is the other answer, and it means the bytes are readable and are not a
 * report: a draft under `synthesize`, or something else entirely.
 */
export function publishedReportFrom(output: StepOutput): Result<Report | null, AppError> {
  const payload = currentPayload(output);
  if (!payload.ok) {
    return payload;
  }

  return ok(publishedReportOf(payload.value));
}

/**
 * Reads a stored artifact as the report the gate published, or `null` when it is
 * something else.
 *
 * The counterpart of {@link claimDraftOf} and the one reader of this shape: the
 * gate step uses it to answer "did I already publish a report", the read surface
 * uses it to serve one, and the report suite uses it to read one back. It refuses
 * a draft on purpose — a draft's numbers point into its own block, so reading it
 * as a report would publish block lines as citation numbers, which is the exact
 * mistake the gate exists to catch.
 *
 * The schema version is the caller's business here, because a bare payload has no
 * version to check. {@link publishedReportFrom} is the reader for a stored output,
 * and it checks the version before sniffing anything.
 */
export function publishedReportOf(payload: unknown): Report | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }

  const record = payload as Record<string, unknown>;
  if (typeof record["title"] !== "string") {
    return null;
  }

  const sections = sectionsOf(record["sections"]);
  const citations = citationsOf(record["citations"]);
  const unsupported = unsupportedOf(record["unsupported"]);
  const stats = statsOf(record["stats"]);
  const metadata = record["metadata"];

  if (sections === null || citations === null || unsupported === null || stats === null) {
    return null;
  }

  if (typeof metadata !== "object" || metadata === null) {
    return null;
  }

  return {
    title: record["title"],
    sections,
    citations,
    unsupported,
    stats,
    metadata: metadata as unknown as ReportMetadata,
  };
}

/** Whether `reason` is one of the four refusals this build can publish. */
function isReason(value: unknown): value is UnsupportedReason {
  return typeof value === "string" && (UNSUPPORTED_REASONS as readonly string[]).includes(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function numbersOf(value: unknown): readonly number[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const numbers = value.filter((entry): entry is number => isCount(entry));

  return numbers.length === value.length ? numbers : null;
}

function sectionsOf(value: unknown): readonly ReportSection[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const sections: ReportSection[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }

    const section = entry as { title?: unknown; claims?: unknown };
    if (typeof section.title !== "string" || !Array.isArray(section.claims)) {
      return null;
    }

    const claims: Claim[] = [];
    for (const listed of section.claims) {
      if (typeof listed !== "object" || listed === null) {
        return null;
      }

      const claim = listed as { id?: unknown; text?: unknown; citations?: unknown };
      const citations = numbersOf(claim.citations);
      if (typeof claim.id !== "string" || typeof claim.text !== "string" || citations === null) {
        return null;
      }

      claims.push({ id: claim.id, text: claim.text, citations });
    }

    sections.push({ title: section.title, claims });
  }

  return sections;
}

function citationsOf(value: unknown): readonly Citation[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const citations: Citation[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }

    const listed = entry as Record<string, unknown>;
    const { n, evidenceId, documentId, url, offset, quote, reachable } = listed;
    if (!isCount(n) || n < 1) {
      return null;
    }

    if (typeof evidenceId !== "string" || typeof documentId !== "string" || typeof url !== "string") {
      return null;
    }

    if (!isCount(offset) || typeof quote !== "string") {
      return null;
    }

    if (reachable !== null && typeof reachable !== "boolean") {
      return null;
    }

    citations.push({ n, evidenceId, documentId, url, offset, quote, reachable });
  }

  return citations;
}

function unsupportedOf(value: unknown): readonly UnsupportedClaim[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const unsupported: UnsupportedClaim[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      return null;
    }

    const listed = entry as Record<string, unknown>;
    const cites = numbersOf(listed["cites"]);
    if (typeof listed["text"] !== "string" || !isReason(listed["reason"]) || cites === null) {
      return null;
    }

    if (typeof listed["section"] !== "string") {
      return null;
    }

    unsupported.push({ text: listed["text"], reason: listed["reason"], cites, section: listed["section"] });
  }

  return unsupported;
}

function statsOf(value: unknown): ReportStats | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }

  const stats = value as Record<string, unknown>;
  const byReason = stats["byReason"];
  if (typeof byReason !== "object" || byReason === null) {
    return null;
  }

  const counts: Record<string, number> = {};
  for (const reason of UNSUPPORTED_REASONS) {
    const count = (byReason as Record<string, unknown>)[reason];
    if (!isCount(count)) {
      return null;
    }

    counts[reason] = count;
  }

  const claimsTotal = stats["claimsTotal"];
  const unsupportedTotal = stats["unsupportedTotal"];
  const offered = stats["citationOffered"];
  const resolved = stats["citationResolved"];
  const ratio = stats["citationResolveRatio"];
  if (!isCount(claimsTotal) || !isCount(unsupportedTotal) || typeof ratio !== "number") {
    return null;
  }
  // Absent in a report this build's predecessor wrote: the two counts were added
  // after the shape, so a reader that demands them would refuse a report it can
  // otherwise read whole. The ratio stays the authority on the pair that is there.
  if (offered !== undefined && !isCount(offered)) {
    return null;
  }
  if (resolved !== undefined && !isCount(resolved)) {
    return null;
  }

  return {
    claimsTotal,
    unsupportedTotal,
    citationOffered: offered ?? 0,
    citationResolved: resolved ?? 0,
    citationResolveRatio: ratio,
    byReason: counts as unknown as Readonly<Record<UnsupportedReason, number>>,
  };
}

/** One claim as a reader sees it: its sentence, then the numbers it rests on. */
function claimLine(claim: Claim): string {
  return claim.citations.length === 0
    ? claim.text
    : `${claim.text} ${claim.citations.map((n) => `[${String(n)}]`).join("")}`;
}

/**
 * The Markdown view: headings, claims with their numbers, and the reference list.
 *
 * The numbers are the report's own, not the block's: what a reader follows is
 * `[2]` → `2. url#offset`, and the block is a detail of the prompt that produced
 * them. An empty reference list renders nothing rather than an empty heading.
 */
export function markdownOf(report: Report): string {
  const blocks: string[] = [`# ${report.title}`];

  for (const section of report.sections) {
    blocks.push(`## ${section.title}`, section.claims.map(claimLine).join("\n\n"));
  }

  if (report.citations.length > 0) {
    blocks.push(
      "## References",
      report.citations.map((entry) => `${String(entry.n)}. ${entry.url}#${String(entry.offset)}`).join("\n"),
    );
  }

  return blocks.join("\n\n");
}

/**
 * The JSON view: the report object, two-space indented, with one trailing newline.
 *
 * `report.json` is not a second shape beside {@link Report} — it *is* that
 * object, so there is no mapping to drift and no field a writer could add that a
 * reader would not see. The bytes are produced here, once, because both read
 * surfaces hand a caller "the report": the CLI prints this string and the API
 * sends this same string, so the two cannot disagree by a space or a newline.
 */
export function reportJsonOf(report: Report): string {
  return `${JSON.stringify(report, null, 2)}\n`;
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

/**
 * One passage as the prompt sees it: its line number, then its words.
 *
 * The number is what the model copies into a claim (`cites: [3]`); the evidence id
 * behind it stays out of the prompt on purpose — twelve hex characters are a
 * transcription surface, one digit is not.
 */
export function evidenceLine(line: number, evidence: Evidence): string {
  return `[${String(line)}] ${evidence.quote}`;
}

/**
 * The evidence block, and the manifest that says which evidence each line is.
 *
 * `shown` is the block's order: `shown[n - 1]` is the evidence line `n` names. The
 * two travel together because a block whose lines and manifest disagree would make
 * every citation in the report resolve to the wrong passage.
 */
export interface EvidenceBlock {
  readonly shown: readonly string[];
  readonly text: string;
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
      // Priced as the line it will become: the number is part of the block.
      const cost = evidenceLine(kept.length + 1, passage).length + 1;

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

/**
 * The checklist: one section per document, its URL as the heading, the first 200
 * characters of its first passage as the one claim — cited by the line it will
 * occupy in the manifest this function also returns.
 *
 * It goes through the same draft shape as a model answer so the gate has one kind
 * of input, not two: a checklist claim is a claim, and it can be refused like any
 * other.
 */
export function checklistOf(
  evidence: readonly Evidence[],
  snippetChars: number = CHECKLIST_SNIPPET_CHARS,
): { readonly sections: readonly DraftSection[]; readonly shown: readonly string[] } {
  const shown: string[] = [];
  const sections: DraftSection[] = [];

  for (const document of documentsOf(evidence)) {
    const first = document.passages[0];
    if (first === undefined) {
      continue;
    }

    shown.push(first.id);
    sections.push({
      title: document.url,
      claims: [{ text: first.quote.slice(0, snippetChars), cites: [shown.length] }],
    });
  }

  return { sections, shown };
}

/** The block handed to the model: each document's URL, then its numbered lines. */
export function blockLinesOf(evidence: readonly Evidence[]): EvidenceBlock {
  const shown: string[] = [];
  const groups: string[][] = [];

  for (const document of documentsOf(evidence)) {
    const lines: string[] = [`# ${document.url}`];

    for (const passage of document.passages) {
      shown.push(passage.id);
      lines.push(evidenceLine(shown.length, passage));
    }

    groups.push(lines);
  }

  return { shown, text: groups.map((lines) => lines.join("\n")).join("\n\n") };
}
