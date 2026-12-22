import { z } from "zod";

import type { AppError } from "../domain/errors.js";
import type { Claim, Citation, Evidence } from "../domain/evidence.js";
import type { Result } from "../domain/result.js";

import { parseWithSchema } from "./parse.js";

export const EvidenceSchema = z
  .object({
    id: z.string().min(1),
    documentId: z.string().min(1),
    url: z.url(),
    quote: z.string().min(1),
    offset: z.number().int().nonnegative(),
    contentHash: z.string().min(1),
    publishedAt: z.number().int().nonnegative().nullable(),
    fetchedAt: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<Evidence>;

export const ClaimSchema = z
  .object({
    id: z.string().min(1),
    text: z.string().min(1),
  })
  .strict() satisfies z.ZodType<Claim>;

export const CitationSchema = z
  .object({
    id: z.string().min(1),
    claimId: z.string().min(1),
    evidenceId: z.string().min(1),
  })
  .strict() satisfies z.ZodType<Citation>;

export const EVIDENCE_KEYS: readonly string[] = Object.keys(EvidenceSchema.shape);
export const CLAIM_KEYS: readonly string[] = Object.keys(ClaimSchema.shape);
export const CITATION_KEYS: readonly string[] = Object.keys(CitationSchema.shape);

export function parseEvidence(input: unknown): Result<Evidence, AppError> {
  return parseWithSchema(EvidenceSchema, "evidence", input);
}

export function parseClaim(input: unknown): Result<Claim, AppError> {
  return parseWithSchema(ClaimSchema, "claim", input);
}

export function parseCitation(input: unknown): Result<Citation, AppError> {
  return parseWithSchema(CitationSchema, "citation", input);
}
