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
