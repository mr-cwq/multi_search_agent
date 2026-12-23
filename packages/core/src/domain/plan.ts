import { isAngleToken } from "./query.js";

/**
 * What a plan says a run will do: the sub-queries it will search, the research
 * angle it pursued to get them, and the outline its report should follow.
 *
 * The plan is a Step Output (ADR-0010), not an event: it can be large, and the
 * log only carries its hash. It is also the input to every retrieval round
 * (ADR-0006), so the queries here are searched verbatim — a plan owns the
 * queries, and the deterministic rewriter is only what stands in when planning
 * fails (ADR-0011).
 *
 * The bounds are deliberately wider than the rewriter's: a model that finds the
 * subject has three good angles is not wrong for not finding eight, and a plan
 * that returns two queries is a thinner run rather than a broken one. What is
 * *not* negotiable is the vocabulary `dimension` comes from — see
 * {@link isAngleToken}.
 */
export interface Plan {
  /** The sub-queries, in the order they should be searched. */
  readonly queries: readonly string[];
  /** The angle this plan is pursuing; one of `ANGLE_TOKENS` in `domain/query.ts`. */
  readonly dimension: string;
  /** The sections the report should have, in order. Not a promise — an outline. */
  readonly outline: readonly string[];
}

export const PLAN_BOUNDS = {
  /** Fewer than three sub-queries is not breadth; the rewriter's own floor is five. */
  minQueries: 3,
  maxQueries: 8,
  /** Fewer than two sections is not an outline; more than five is a table of contents. */
  minSections: 2,
  maxSections: 5,
} as const;

/** Whether `value` is a usable plan dimension. Re-exported so callers import one place. */
export function isPlanDimension(value: unknown): value is string {
  return isAngleToken(value);
}
