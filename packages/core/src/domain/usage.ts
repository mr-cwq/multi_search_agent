/**
 * What one call cost, in the only unit that adds up without drift: integer
 * micro dollars, plus the token counts they were priced from.
 *
 * Usage is reported once, at the end of an attempt, inside the `step.ended`
 * event. There is no usage table and no running counter kept beside the log: a
 * total is always a fold over the events, so it cannot disagree with the facts
 * that produced it.
 */
export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly microUsd: number;
}

/**
 * The two halves of a token count, as a closed list.
 *
 * A metric label may only take values the domain names, and "which way the tokens
 * went" is part of what the domain already says: a prompt is paid for once, an
 * answer is paid for more.
 */
export const TOKEN_DIRECTIONS = ["input", "output"] as const;

export type TokenDirection = (typeof TOKEN_DIRECTIONS)[number];
