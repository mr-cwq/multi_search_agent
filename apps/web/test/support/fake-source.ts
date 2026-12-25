import type { RunEvent } from "@msa/core/browser";

import type { LiveSource } from "../../src/live/follow";

/**
 * A stream with no socket.
 *
 * `LiveSource` is two methods and an object literal, which is the point of its shape:
 * a test can open a "connection", push frames at it the way the wire encodes them, fail
 * it five times, and count how often it was closed — none of which needs a server, a
 * browser, or a timer.
 */
export interface FakeSource {
  readonly source: LiveSource;
  /** How many times `close()` was called. One, for a follower that stopped once. */
  readonly closes: number[];
  frame: (value: RunEvent | string) => void;
  error: () => void;
}

export function fakeSource(): FakeSource {
  const listeners = new Map<string, (event: unknown) => void>();
  const closes: number[] = [];

  return {
    source: {
      addEventListener: (type, listener): void => {
        listeners.set(type, listener);
      },
      close: (): void => {
        closes.push(1);
      },
    },
    closes,
    frame: (value): void => {
      listeners.get("message")?.({ data: typeof value === "string" ? value : JSON.stringify(value) });
    },
    error: (): void => {
      listeners.get("error")?.({});
    },
  };
}

/** A source that is never pushed at, for a page test that only needs the stream to exist. */
export const quietSource = (): LiveSource => fakeSource().source;
