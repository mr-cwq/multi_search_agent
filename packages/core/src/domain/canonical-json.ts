import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";

/**
 * JSON with one spelling per value: object keys sorted, nothing else reordered.
 *
 * This exists so a digest can stand for a payload. `JSON.stringify` keeps keys
 * in insertion order, so two objects that mean the same thing can produce two
 * different strings — and a hash that changes with the order a caller happened
 * to build its object in is a hash of the caller, not of the payload.
 *
 * The other half of that promise is refusing what JSON cannot carry. A key
 * holding `undefined` disappears; `NaN` becomes `null`; a `Date` becomes a
 * string. Writing the rewritten form would compute a digest of a value that
 * would never be read back, so those are errors rather than best efforts.
 */
export function canonicalJson(value: unknown): Result<string, AppError> {
  const written = write(value, []);

  return written === undefined
    ? err(
        appError(
          "E_INPUT_INVALID_VALUE",
          "value is not representable as JSON: found undefined, a function or symbol, a non-finite number, a class instance, or a cycle",
        ),
      )
    : ok(written);
}

/** `undefined` means "JSON cannot carry this", which the caller turns into an error. */
function write(value: unknown, seen: readonly object[]): string | undefined {
  if (value === null) {
    return "null";
  }

  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  }
  if (typeof value !== "object") {
    return undefined;
  }

  // A shared sub-object is fine; a cycle is not, and recursing into one would
  // never return. Comparing by identity is what makes the difference visible.
  if (seen.includes(value)) {
    return undefined;
  }
  const nested = [...seen, value];

  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      const written = write(item, nested);
      if (written === undefined) {
        return undefined;
      }
      items.push(written);
    }

    return `[${items.join(",")}]`;
  }

  // A class instance (a `Date`, a `Map`, a model object) carries meaning JSON
  // does not see: only its own enumerable properties would survive.
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    return undefined;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return undefined;
  }

  const members: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const written = write((value as Record<string, unknown>)[key], nested);
    if (written === undefined) {
      return undefined;
    }
    members.push(`${JSON.stringify(key)}:${written}`);
  }

  return `{${members.join(",")}}`;
}
