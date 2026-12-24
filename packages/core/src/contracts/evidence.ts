import { z } from "zod";

import type { AppError } from "../domain/errors.js";
import type { Evidence } from "../domain/evidence.js";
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

export const EVIDENCE_KEYS: readonly string[] = Object.keys(EvidenceSchema.shape);

export function parseEvidence(input: unknown): Result<Evidence, AppError> {
  return parseWithSchema(EvidenceSchema, "evidence", input);
}
