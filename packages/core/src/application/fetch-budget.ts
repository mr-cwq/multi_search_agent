import type { Clock } from "../ports/clock.js";

/**
 * What one round may spend on fetching, counted in the clock the run already uses.
 *
 * Twenty seconds is the whole round, not one page. A round that fetches six pages
 * at a page-per-second is reading; a round whose first page hangs until the page
 * timeout, whose second hangs too, is a round spending the run's wall time to learn
 * that one host is slow. So the budget is a single number the fetch loop asks
 * before each candidate, and the two answers it can give — "less than a page is
 * left, cut the next timeout down" and "nothing is left, skip the rest" — are the
 * whole policy.
 *
 * The number is a reviewed constant rather than configuration: an operator who
 * wanted a different one would be describing a different product (a crawler, not a
 * research run), and the ticket that introduced this settled twenty seconds.
 *
 * Measured on the injected clock, so a suite can spend the budget without waiting
 * for it, and so the politeness gate's own waits count against it — they are real
 * time spent on this round's fetching.
 */

/** A round's whole fetch budget: twenty seconds of the run's wall time. */
export const STEP_FETCH_BUDGET_MS = 20_000;

export interface FetchBudget {
  readonly budgetMs: number;
  /** What is left, never below zero: a spent budget is not a negative one. */
  remainingMs(): number;
  /** What this round has spent so far. */
  spentMs(): number;
}

export function createFetchBudget(
  clock: Clock,
  budgetMs: number = STEP_FETCH_BUDGET_MS,
): FetchBudget {
  const startedAt = clock.now();
  const spent = (): number => Math.max(clock.now() - startedAt, 0);

  return {
    budgetMs,
    remainingMs: (): number => Math.max(budgetMs - spent(), 0),
    spentMs: spent,
  };
}
