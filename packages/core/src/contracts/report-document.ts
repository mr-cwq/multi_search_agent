import { z } from "zod";

import { UNSUPPORTED_REASONS } from "../domain/claim.js";
import type { UnsupportedClaim } from "../domain/claim.js";
import type { Report, ReportMetadata, ReportSection } from "../domain/report.js";
import { DEGRADE_REASONS } from "../domain/run-event.js";

import { ClaimSchema, CitationSchema, ReportStatsSchema } from "./report.js";
import { UsageSchema } from "./run-event.js";

/**
 * The report as it is **published**, not as it is asked for.
 *
 * `contracts/report.ts` holds two shapes that look similar and answer opposite
 * questions: `ReportAnswerSchema` judges what a model handed us (and refuses
 * shapes the gate could not check), and the pieces beside it describe a claim and
 * a citation as they appear in a report. Neither of those is the whole document —
 * a page that renders a report needs the title, the sections, the reference list,
 * the refusals, the stats and the metadata in one value, and it needs to know that
 * it got all of them or none.
 *
 * That is what this schema is, and it is `strict` for the reason every envelope in
 * this repository is: a report that grew a seventh block must make a reader say "I
 * cannot read this version" rather than render a page that silently lacks it. The
 * web is the only consumer today; the CLI's reader is `publishedReportOf`, a sniff
 * that tolerates the fields an older row may not have. Two readers for two jobs —
 * but both read the same shape, and this one names it.
 *
 * It lives in its own file rather than in `contracts/report.ts` because it needs
 * `UsageSchema`, and `contracts/run-event.ts` already imports `ReportStatsSchema`
 * from `report.ts`: putting both in one file would make those two modules import
 * each other, and a cycle that is only broken by evaluation order is a cycle.
 */

/** A claim the gate refused, with the reason and the lines it offered. */
export const UnsupportedClaimSchema = z
  .object({
    text: z.string().min(1),
    reason: z.enum(UNSUPPORTED_REASONS),
    // Block lines as the model wrote them, so a reader can find the passage it
    // meant — including when that passage is what went missing.
    cites: z.array(z.number().int().positive()),
    section: z.string().min(1),
  })
  .strict() satisfies z.ZodType<UnsupportedClaim>;

/** One heading and the claims that survived under it. */
export const ReportSectionSchema = z
  .object({
    title: z.string().min(1),
    claims: z.array(ClaimSchema),
  })
  .strict() satisfies z.ZodType<ReportSection>;

/**
 * What the report says about its own making: rounds, sources, what was given up,
 * and what it cost.
 *
 * `degraded` is the closed list of ADR-0012 reasons rather than free text: a page
 * that shows "this run narrowed itself" has to be able to say which narrowing, and
 * a string nobody enumerated would be a fifth reason the domain does not know.
 */
export const ReportMetadataSchema = z
  .object({
    rounds: z.number().int().nonnegative(),
    sources: z.array(z.string()),
    degraded: z.array(z.enum(DEGRADE_REASONS)),
    usage: UsageSchema,
    // Six decimals, built by string from integer micro-dollars (ADR-0009). The
    // pattern is the format's, not a number's: `0.100000` is money, `0.1` is a float.
    costUsd: z.string().regex(/^-?\d+\.\d{6}$/u, "costUsd is micro-dollars rendered with six decimals"),
    pricingVersion: z.string().min(1),
    model: z.string().min(1),
    gateVersion: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<ReportMetadata>;

/** The whole document a report page reads, or nothing. */
export const ReportDocumentSchema = z
  .object({
    title: z.string().min(1),
    sections: z.array(ReportSectionSchema),
    citations: z.array(CitationSchema),
    unsupported: z.array(UnsupportedClaimSchema),
    stats: ReportStatsSchema,
    metadata: ReportMetadataSchema,
  })
  .strict() satisfies z.ZodType<Report>;
