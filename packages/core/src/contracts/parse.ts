import type { z } from "zod";

import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

/** Where a schema failure happened, as a dotted path (`constraints.maxRounds`). */
export function issuePath(error: z.ZodError): string {
  const first = error.issues[0];

  return first === undefined ? "" : first.path.map((segment) => String(segment)).join(".");
}

/**
 * The only way a contract turns `unknown` into a domain value: never throws,
 * always names the offending field.
 */
export function parseWithSchema<T>(
  schema: z.ZodType<T>,
  label: string,
  input: unknown,
): Result<T, AppError> {
  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return ok(parsed.data);
  }

  return err(
    appError("E_INPUT_INVALID", `${label} does not match the contract`, {
      path: issuePath(parsed.error),
    }),
  );
}
