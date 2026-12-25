import { z } from "zod";

import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";
import { STEP_KINDS } from "../domain/run.js";
import type { Run, Step } from "../domain/run.js";
import type { RunSnapshot } from "../domain/run-event.js";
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

/**
 * One run and its steps, as `GET /runs` and `GET /runs/:id` hand them over.
 *
 * It lives here rather than in `apps/api` because a browser has to validate the
 * body it receives, and validating it against a shape the web invented would be
 * exactly the second opinion ADR-0025 exists to prevent. `metricsReported` is a
 * marker, not a number: the list must not learn a run's cost from it, and `strict`
 * is what makes a field added to the projection a loud contract failure instead of
 * a silently ignored extra.
 */
export const RunSnapshotSchema = z
  .object({
    run: RunSchema,
    steps: z.array(StepSchema),
    metricsReported: z.boolean(),
    lastSeq: z.number().int().nonnegative(),
  })
  .strict() satisfies z.ZodType<RunSnapshot>;

export const RUN_SNAPSHOT_KEYS: readonly string[] = Object.keys(RunSnapshotSchema.shape);

export function parseRun(input: unknown): Result<Run, AppError> {
  return parseWithSchema(RunSchema, "run", input);
}

export function parseStep(input: unknown): Result<Step, AppError> {
  return parseWithSchema(StepSchema, "step", input);
}
