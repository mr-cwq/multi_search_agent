import { z } from "zod";

import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";
import { STEP_KINDS } from "../domain/run.js";
import type { Run, Step } from "../domain/run.js";
import { RUN_STATUSES, STEP_STATUSES } from "../domain/status.js";

import { parseWithSchema } from "./parse.js";

/**
 * `satisfies z.ZodType<Run>` is the anti-drift hinge: change a domain field
 * without changing the schema (or the reverse) and `pnpm typecheck` fails.
 */
export const RunSchema = z
  .object({
    id: z.string().min(1),
    question: z.string().min(1),
    status: z.enum(RUN_STATUSES),
    createdAt: z.number().int().nonnegative(),
    constraints: z
      .object({
        maxRounds: z.number().int().min(1).max(5),
        budgetUsd: z.number().positive(),
      })
      .strict(),
  })
  .strict() satisfies z.ZodType<Run>;

export const StepSchema = z
  .object({
    id: z.string().min(1),
    runId: z.string().min(1),
    kind: z.enum(STEP_KINDS),
    inputHash: z.string().min(1),
    status: z.enum(STEP_STATUSES),
    attempts: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<Step>;

export const RUN_KEYS: readonly string[] = Object.keys(RunSchema.shape);
export const STEP_KEYS: readonly string[] = Object.keys(StepSchema.shape);

export function parseRun(input: unknown): Result<Run, AppError> {
  return parseWithSchema(RunSchema, "run", input);
}

export function parseStep(input: unknown): Result<Step, AppError> {
  return parseWithSchema(StepSchema, "step", input);
}
