import type { RunEvent } from "../domain/run-event.js";
import type { Usage } from "../domain/usage.js";

/**
 * What a run has spent so far: a fold over the log, never a counter kept beside
 * it. Nothing in the store counts money — every attempt reports its own usage
 * once, in its `step.ended`, and a total is whatever those events add up to.
 */
export function usageOf(events: readonly RunEvent[]): Usage {
  const total = { inputTokens: 0, outputTokens: 0, microUsd: 0 };

  for (const event of events) {
    const { payload } = event;
    if (payload.type !== "step.ended" || payload.usage === undefined) {
      continue;
    }

    total.inputTokens += payload.usage.inputTokens;
    total.outputTokens += payload.usage.outputTokens;
    total.microUsd += payload.usage.microUsd;
  }

  return total;
}
