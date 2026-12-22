import type { Clock } from "../../src/ports/clock.js";

/**
 * Time under the test's control.
 *
 * The politeness gate's behaviour *is* a sequence of waits, so the waits are
 * what the suite reads: every `sleep` is recorded, and `now` only moves when a
 * test says so. A suite that proved the 300 ms gap by sleeping 300 ms would
 * take minutes and prove less, because it would never show the exact number.
 */
export interface FakeClock extends Clock {
  /** Every sleep this clock was asked for, in order, in milliseconds. */
  readonly waits: readonly number[];
  advance(ms: number): void;
}

export const CLOCK_START = 1766400000000;

export function createFakeClock(start = CLOCK_START): FakeClock {
  let now = start;
  const waits: number[] = [];

  return {
    now: () => now,

    sleep: async (ms: number, signal?: AbortSignal): Promise<boolean> => {
      waits.push(ms);

      if (signal?.aborted === true) {
        return false;
      }

      now += ms;
      // A turn of the event loop, so concurrent callers interleave the way they
      // would over a real timer instead of running to completion one at a time.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });

      return !(signal?.aborted ?? false);
    },

    advance: (ms: number) => {
      now += ms;
    },

    get waits() {
      return [...waits];
    },
  };
}
