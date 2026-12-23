import { z } from "zod";

import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { PLAN_BOUNDS, isPlanDimension } from "../domain/plan.js";
import type { Plan } from "../domain/plan.js";
import { ANGLE_TOKENS } from "../domain/query.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

import { issuePath } from "./parse.js";

/**
 * A Plan as a contract, held to the domain by `satisfies z.ZodType<Plan>`.
 *
 * The refusals here are `E_LLM_SCHEMA` rather than `E_INPUT_INVALID`: this shape
 * comes from a model, not from a person, and the code is what tells the repair
 * loop (one retry, ADR-0011) that trying again with the rejection quoted back is
 * the right move. Semantic triage in `contracts/errors.ts` already classifies the
 * code as retryable-once.
 */
const queryText = z.string().trim().min(1, "a query must have text");

export const PlanSchema = z
  .object({
    queries: z
      .array(queryText)
      .min(PLAN_BOUNDS.minQueries)
      .max(PLAN_BOUNDS.maxQueries)
      .refine(
        (queries) => new Set(queries).size === queries.length,
        "two queries are the same string, and the same search would be paid for twice",
      ),
    dimension: z
      .string()
      .refine(isPlanDimension, `dimension must be one of: ${ANGLE_TOKENS.join(", ")}`),
    outline: z
      .array(z.string().trim().min(1, "a section must have a title"))
      .min(PLAN_BOUNDS.minSections)
      .max(PLAN_BOUNDS.maxSections),
  })
  .strict() satisfies z.ZodType<Plan>;

function refuse(message: string, path: string): AppError {
  return appError(
    "E_LLM_SCHEMA",
    `the plan does not match the contract${path === "" ? "" : ` at ${path}`}: ${message}`,
    { path, reason: "plan_schema" },
  );
}

/** Turns whatever the model produced into a Plan, or says exactly which field is wrong. */
export function parsePlan(input: unknown): Result<Plan, AppError> {
  const parsed = PlanSchema.safeParse(input);
  if (parsed.success) {
    return ok(parsed.data);
  }

  const first = parsed.error.issues[0];
  const path = issuePath(parsed.error);
  const message = first?.message ?? "invalid value";
  // Quoting the offending value back is what makes the repair retry useful: the
  // model sees the string it sent, not just the rule it broke.
  const said = saidAt(input, path);

  return err(refuse(said === null ? message : `${message} (got ${said})`, path));
}

/** The JSON of whatever sat at `path` in the model's answer, when it is a scalar. */
function saidAt(input: unknown, path: string): string | null {
  if (path === "") {
    return null;
  }

  let node: unknown = input;
  for (const segment of path.split(".")) {
    if (typeof node !== "object" || node === null) {
      return null;
    }
    node = (node as Record<string, unknown>)[segment];
  }

  return typeof node === "string" || typeof node === "number" ? JSON.stringify(node) : null;
}
