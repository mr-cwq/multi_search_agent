import type { ScriptTurn } from "./harness.js";
import { planAnswer, reportAnswer } from "./harness.js";

/**
 * The two answers a "one round, one report" case needs: a plan the scheduler
 * accepts, then a report written from what the round read.
 *
 * It lives beside the harness rather than in each suite because three suites now
 * need the same two turns — `run/`, `inspect/`, `load/` — and a script copied
 * three times is a script that drifts three ways. A caller that needs a different
 * answer still passes its own array; this is only the default the shape implies.
 */
export function oneRoundScript(): readonly ScriptTurn[] {
  return [
    { text: planAnswer(), usage: { inputTokens: 120, outputTokens: 40 } },
    { text: reportAnswer(), usage: { inputTokens: 200, outputTokens: 120 } },
  ];
}
