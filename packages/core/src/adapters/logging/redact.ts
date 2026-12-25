import { maskedLocations } from "../../application/step-summary.js";

const MASK = "***";

const SECRET_PATTERNS: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  // OpenAI-style keys, and anything else shaped like one.
  { pattern: /\bsk-[A-Za-z0-9_-]{6,}/g, replacement: MASK },
  // GitHub personal access tokens.
  { pattern: /\bghp_[A-Za-z0-9]{16,}/g, replacement: MASK },
  // Authorization headers, with or without the word "Bearer" being quoted.
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/g, replacement: `Bearer ${MASK}` },
];

/** Beyond this depth a value is truncated rather than walked; also stops cycles. */
const MAX_DEPTH = 8;

export function scrubText(text: string): string {
  let safe = text;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    safe = safe.replace(pattern, replacement);
  }

  return safe;
}

/**
 * Redacts a value before it can reach a sink. Errors become plain objects here,
 * because their stack is one of the places a token leaks from.
 */
export function scrub(value: unknown): unknown {
  return scrubValue(value, 0, "");
}

/**
 * One event as one JSONL line, scrubbed by the same rules the logger uses.
 *
 * `msa export` writes these, and the requirement it has to meet is that the file
 * is exactly as clean as the log: keys go, and so do the addresses inside a
 * `detail` — a step's sentence about the page it could not read is the one place a
 * URL or a path travels out of a run and into a ticket.
 */
export function scrubbedLine(value: unknown): string {
  return JSON.stringify(scrubValue(value, 0, ""));
}

function scrubValue(value: unknown, depth: number, key: string): unknown {
  if (typeof value === "string") {
    const safe = scrubText(value);

    return key === "detail" ? maskedLocations(safe) : safe;
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (depth >= MAX_DEPTH) {
    return "[truncated]";
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubText(value.message),
      stack: value.stack === undefined ? undefined : scrubText(value.stack),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item: unknown) => scrubValue(item, depth + 1, key));
  }

  const redacted: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    redacted[scrubText(name)] = scrubValue(item, depth + 1, name);
  }

  return redacted;
}
