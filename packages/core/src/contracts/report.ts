import { z } from "zod";

import type { Claim, Citation, ReportStats } from "../domain/claim.js";
import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { REPORT_BOUNDS } from "../domain/report.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

import { issuePath, parseWithSchema } from "./parse.js";

/**
 * A report answer as a contract: a title, and sections of claims whose citations
 * the support gate will later resolve and judge.
 *
 * What is checked here is shape, not truth. Whether a claim is supported by what
 * it cites is the gate's question (S3), and a contract that tried to answer it
 * would be a second, weaker judge of the same thing. What the contract does
 * refuse is the shapes that make the gate impossible: an empty section (nothing
 * to check), a duplicate heading (two anchors with one name), and a claim with no
 * text (a sentence that asserts nothing, with or without a citation).
 *
 * A claim that cites **nothing** is accepted on purpose. `cites: []` is the shape
 * of an unsupported claim, and unsupported is a verdict the report has to be able
 * to publish — as `no_citation` in `unsupported`, counted in the stats, visible to
 * a reader. Refusing it here would turn a truthfulness problem into a schema
 * failure, spend a repair call on it, and lose the evidence of what the model
 * actually asserted.
 *
 * The refusals are `E_LLM_SCHEMA`, because this shape comes from a model and the
 * repair loop (one retry) is what a schema failure is for.
 */

const heading = z.string().trim().min(1, "a section must have a title");

const claim = z
  .object({
    text: z.string().trim().min(1, "a claim must say something"),
    // Block numbers are 1-based; `0` or a fraction cannot name a line. Whether the
    // number names a line that exists is the gate's question, not the contract's.
    cites: z
      .array(z.number().int().positive("a citation is a block line number, from one"))
      .default([]),
  })
  .strict();

const section = z
  .object({
    title: heading,
    claims: z.array(claim).min(1, "a section must carry at least one claim"),
  })
  .strict();

/** What a model's report answer must look like to be accepted at all. */
export const ReportAnswerSchema = z
  .object({
    title: z.string().trim().min(1, "a report must have a title"),
    sections: z
      .array(section)
      .min(REPORT_BOUNDS.minSections)
      .max(REPORT_BOUNDS.maxSections)
      .refine(
        (sections) => new Set(sections.map((entry) => entry.title)).size === sections.length,
        "two sections share a heading, so their anchors cannot be told apart",
      ),
  })
  .strict();

export interface ReportAnswer {
  readonly title: string;
  readonly sections: readonly {
    readonly title: string;
    readonly claims: readonly { readonly text: string; readonly cites: readonly number[] }[];
  }[];
}

function refuse(message: string, path: string): AppError {
  return appError(
    "E_LLM_SCHEMA",
    `the report does not match the contract${path === "" ? "" : ` at ${path}`}: ${message}`,
    { path, reason: "report_schema" },
  );
}

export function parseReportAnswer(input: unknown): Result<ReportAnswer, AppError> {
  const parsed = ReportAnswerSchema.safeParse(input);
  if (parsed.success) {
    return ok(parsed.data);
  }

  const first = parsed.error.issues[0];
  const path = issuePath(parsed.error);

  return err(refuse(first?.message ?? "invalid value", path));
}

/**
 * The report's own two shapes, as published rather than as asked for: a claim with
 * a name and the numbers it cites, and one resolved citation.
 *
 * A published claim may in principle cite nothing — the type allows it, because
 * the gate is what decides a claim is supported, and this contract only describes
 * what a report is made of. In practice the gate drops an uncited claim rather
 * than publishing it, which is a fact about the gate, not about the shape.
 */
export const ClaimSchema = z
  .object({
    id: z.string().min(1),
    text: z.string().min(1),
    citations: z.array(z.number().int().positive()),
  })
  .strict() satisfies z.ZodType<Claim>;

export const CitationSchema = z
  .object({
    n: z.number().int().positive(),
    evidenceId: z.string().min(1),
    documentId: z.string().min(1),
    url: z.url(),
    offset: z.number().int().nonnegative(),
    quote: z.string().min(1),
    // `null` is "not asked", which S3 never fills in (ADR-0020).
    reachable: z.boolean().nullable(),
  })
  .strict() satisfies z.ZodType<Citation>;

export const CLAIM_KEYS: readonly string[] = Object.keys(ClaimSchema.shape);
export const CITATION_KEYS: readonly string[] = Object.keys(CitationSchema.shape);

/**
 * The report's own numbers, as published: every reason always present, so a
 * dashboard's series does not appear and disappear as a run happens to refuse
 * nothing. The same shape rides on `step.ended`, which is why it is a contract
 * and not two private counters.
 */
export const ReportStatsSchema = z
  .object({
    claimsTotal: z.number().int().nonnegative(),
    unsupportedTotal: z.number().int().nonnegative(),
    // Defaulted rather than required so a report written before these counts
    // existed still parses: the ratio was there and is still the authority on the
    // two it was made from, so an absent pair reads as "not counted", not as broken.
    citationOffered: z.number().int().nonnegative().default(0),
    citationResolved: z.number().int().nonnegative().default(0),
    citationResolveRatio: z.number().min(0).max(1),
    byReason: z
      .object({
        no_citation: z.number().int().nonnegative(),
        missing_evidence: z.number().int().nonnegative(),
        offset_mismatch: z.number().int().nonnegative(),
        source_gone: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict() satisfies z.ZodType<ReportStats>;

export function parseClaim(input: unknown): Result<Claim, AppError> {
  return parseWithSchema(ClaimSchema, "claim", input);
}

export function parseCitation(input: unknown): Result<Citation, AppError> {
  return parseWithSchema(CitationSchema, "citation", input);
}
