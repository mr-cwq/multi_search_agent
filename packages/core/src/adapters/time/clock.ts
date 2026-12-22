import { setTimeout as delay } from "node:timers/promises";

import type { Clock } from "../../ports/clock.js";

/**
 * The real clock. `sleep` is `node:timers/promises` with the caller's signal, so
 * an aborted wait costs nothing and leaves no timer behind.
 *
 * `now` is `Date.now`, not a monotonic reading: every timestamp in a run is
 * wall-clock, and a gate that measured gaps with one clock and wrote times with
 * another could report a 300 ms gap that no reader can reproduce.
 */
export function createSystemClock(): Clock {
  return {
    now: () => Date.now(),

    sleep: async (ms: number, signal?: AbortSignal): Promise<boolean> => {
      if (signal?.aborted === true) {
        return false;
      }

      try {
        await delay(ms, undefined, signal === undefined ? {} : { signal });

        return true;
      } catch {
        // Only an abort rejects here; the caller asked to stop waiting.
        return false;
      }
    },
  };
}
