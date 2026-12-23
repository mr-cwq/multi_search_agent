import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

/**
 * Counting slots, and the one thing the naive version gets wrong: a caller that
 * gives up while queued.
 *
 * Two shapes of work in this build contend for a small fixed number of
 * something — sockets (six, process-wide, already counted by the politeness
 * gate) and model calls (one at a time, because a second concurrent call buys no
 * speed on a shared quota and makes the bill harder to attribute). Waiting for
 * either must not be a promise that can only ever resolve: a cancelled run whose
 * fetch is queued behind someone else's has to stop *now*, not when a slot
 * happens to free.
 *
 * So `acquire` is cancellable, and a waiter that is cancelled is taken out of
 * the queue rather than left in it to be handed a slot nobody will release.
 * `run` is the same thing for callers that do not want to hold the handle.
 */

/** Giving the slot back. Idempotent: a double release must not mint a slot. */
export type Release = () => void;

export interface Semaphore {
  /**
   * One slot, or the wait for one. `E_CANCELLED` is answered the moment `signal`
   * aborts, whether the caller was queued or had not been queued yet.
   */
  acquire(signal?: AbortSignal): Promise<Result<Release, AppError>>;

  /** `work` under one slot. The slot is released however `work` ends. */
  run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<Result<T, AppError>>;
}

export interface SemaphoreStats {
  readonly capacity: number;
  /** Slots held right now. */
  readonly inUse: number;
  /** Callers waiting for one, in arrival order. */
  readonly queued: number;
}

export interface SemaphoreHandle extends Semaphore {
  stats(): SemaphoreStats;
}

function cancelled(): AppError {
  return appError("E_CANCELLED", "the wait for a slot was cancelled", {
    reason: "cancelled_while_waiting",
  });
}

interface Waiter {
  grant(): void;
}

export function createSemaphore(capacity: number): Result<SemaphoreHandle, AppError> {
  if (!Number.isInteger(capacity) || capacity < 1) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `a slot count is a whole number from 1, got ${String(capacity)}`, {
        capacity: String(capacity),
      }),
    );
  }

  let free = capacity;
  const waiting: Waiter[] = [];

  /** Hand the slot straight to the next waiter, so `free` never dips and re-rises. */
  function release(): void {
    const next = waiting.shift();

    if (next === undefined) {
      free += 1;

      return;
    }

    next.grant();
  }

  function hold(): Release {
    let handedBack = false;

    return () => {
      if (handedBack) {
        return;
      }

      handedBack = true;
      release();
    };
  }

  function acquire(signal?: AbortSignal): Promise<Result<Release, AppError>> {
    if (signal?.aborted === true) {
      return Promise.resolve(err(cancelled()));
    }

    if (free > 0) {
      free -= 1;

      return Promise.resolve(ok(hold()));
    }

    return new Promise<Result<Release, AppError>>((resolve) => {
      const stopListening = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };

      const entry: Waiter = {
        grant: () => {
          stopListening();
          resolve(ok(hold()));
        },
      };

      // Cancelled while queued: leave the queue, so the next release neither
      // resolves this promise a second time nor wastes the slot on nobody.
      const onAbort = (): void => {
        const at = waiting.indexOf(entry);
        if (at >= 0) {
          waiting.splice(at, 1);
        }

        stopListening();
        resolve(err(cancelled()));
      };

      waiting.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<Result<T, AppError>> {
    const held = await acquire(signal);
    if (!held.ok) {
      return held;
    }

    try {
      return ok(await work());
    } finally {
      held.value();
    }
  }

  return ok({
    acquire,
    run,
    stats: () => ({ capacity, inUse: capacity - free, queued: waiting.length }),
  });
}
