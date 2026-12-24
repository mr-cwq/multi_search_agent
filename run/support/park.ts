/**
 * A place where a request can be held still while a test looks at it.
 *
 * The scheduler's properties are about *when* things happen, and a fake that
 * answers immediately has no "when": two calls that overlap and two calls that
 * queue look identical. Holding a request open makes the difference observable —
 * how many are inside at once, and whether a second one got in before the first
 * came out.
 *
 * Real sockets make the same thing observable by being slow, which is why the
 * suite would otherwise need timers and would be flaky for it.
 */

export interface Park {
  /** Enters, counts, and waits for a release. Pair with {@link Park.release}. */
  enter(): Promise<void>;
  /** Lets `count` waiters through, in arrival order. */
  release(count?: number): void;
  /** Requests parked right now. */
  inFlight(): number;
  /** The most that were ever parked at once. */
  peak(): number;
  /** How many requests have entered since the park was made. */
  entered(): number;
  /** Resolves once `count` requests are waiting. */
  whenParked(count: number): Promise<void>;
  /** Resolves once `count` requests have entered, however many have since left. */
  whenEntered(count: number): Promise<void>;
}

export function createPark(): Park {
  const waiting: (() => void)[] = [];
  let inside = 0;
  let highest = 0;
  let total = 0;
  const watchers: { readonly count: number; readonly resolve: () => void }[] = [];
  const arrivalWatch: { readonly count: number; readonly resolve: () => void }[] = [];

  const announce = (): void => {
    for (const watcher of [...watchers]) {
      if (waiting.length >= watcher.count) {
        watchers.splice(watchers.indexOf(watcher), 1);
        watcher.resolve();
      }
    }
  };

  return {
    enter: () =>
      new Promise<void>((resolve) => {
        inside += 1;
        total += 1;
        highest = Math.max(highest, inside);
        waiting.push(() => {
          inside -= 1;
          resolve();
        });
        announce();
        for (const watcher of [...arrivalWatch]) {
          if (total >= watcher.count) {
            arrivalWatch.splice(arrivalWatch.indexOf(watcher), 1);
            watcher.resolve();
          }
        }
      }),

    release: (count = 1) => {
      for (let index = 0; index < count; index += 1) {
        const next = waiting.shift();
        if (next === undefined) {
          return;
        }
        next();
      }
    },

    inFlight: () => inside,
    peak: () => highest,
    entered: () => total,
    whenParked: (count) =>
      new Promise<void>((resolve) => {
        if (waiting.length >= count) {
          resolve();

          return;
        }
        watchers.push({ count, resolve });
      }),
    whenEntered: (count) =>
      new Promise<void>((resolve) => {
        if (total >= count) {
          resolve();

          return;
        }
        arrivalWatch.push({ count, resolve });
      }),
  };
}
