import type { AppError} from "../domain/errors.js";
import { appError } from "../domain/errors.js";
import { err } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { Clock } from "../ports/clock.js";
import type { FetchPort, FetchTarget } from "../ports/fetch.js";

import { fetchPage } from "./fetch-page.js";
import type { FetchPolicy, FetchedPage } from "./fetch-page.js";
import type { RobotsPolicy } from "./robots-policy.js";
import { robotsSkipError } from "./robots-policy.js";
import { createSemaphore } from "./semaphore.js";

/**
 * The politeness gate: the thing that decides *when* a URL may be asked, in
 * front of the thing that decides *whether* it may be.
 *
 * Three limits, each with a reason:
 *
 * - **Six sockets, process-wide.** One agent on one machine with one IP is a
 *   guest; six is the most a host can expect without being told to go away.
 *   robots.txt fetches take a slot too — they are sockets, and a cap that does
 *   not count them is a cap that the first cold host walks through.
 * - **One per host, at least 300 ms apart — or the host's `crawl-delay`, if it
 *   asked for more.** The `Disallow` rules are the other half of what robots.txt
 *   asks for. Requests to one host are sequential, so the gap is a real gap and
 *   not an average over a burst.
 * - **Backoff after a host fails: 1 s, 2 s, 4 s, then 4 s.** A host that just
 *   refused us is not a host to hit faster. One success resets the count: a
 *   working host has earned its pace back.
 *
 * A per-host wait is spent inside that host's turn and before taking a global
 * slot, so a slow host cannot starve the others of sockets.
 */

export interface PolitenessPolicy {
  /** Read robots.txt before asking. Off is a deliberate act, and it is logged. */
  readonly respectRobots?: boolean;
  readonly maxConcurrent?: number;
  readonly hostGapMs?: number;
  /** Waits for consecutive failures, in order; the last one repeats. */
  readonly backoffMs?: readonly number[];
}

export type PolitenessDefaults = Required<PolitenessPolicy>;

export const DEFAULT_POLITENESS: PolitenessDefaults = {
  respectRobots: true,
  maxConcurrent: 6,
  hostGapMs: 300,
  backoffMs: [1000, 2000, 4000],
};

export interface PoliteFetcherOptions {
  readonly port: FetchPort;
  readonly robots: RobotsPolicy;
  readonly clock: Clock;
  readonly policy?: PolitenessPolicy;
  /** Per-request limits for the page and for every robots.txt fetch. */
  readonly fetchPolicy?: FetchPolicy;
  /** Where "robots.txt is not being read" is said out loud, once. */
  readonly warn?: (message: string, fields?: Readonly<Record<string, unknown>>) => void;
}

export interface PoliteFetcher {
  /**
   * One page, through every gate: politeness, robots, the per-host backoff and the
   * page's own limits.
   *
   * `page` overrides this gate's configured page policy for this call only, and
   * exists for one reason: the round's fetch budget. When five seconds of the round
   * are left, the next page must be given five — a deadline that outlives the
   * budget is a budget that is not one.
   */
  fetch(
    target: FetchTarget,
    signal?: AbortSignal,
    pageLimits?: Partial<FetchPolicy>,
  ): Promise<Result<FetchedPage, AppError>>;
  /** Page requests this gate has started. robots.txt is counted by the policy. */
  started(): number;
}

interface HostState {
  /**
   * When the last request to this host *finished*; null for "never".
   *
   * Finished, not started: a gap measured between starts is a gap the far end
   * cannot see, because the second request lands one connect later and the two
   * arrivals end up closer together than the wait was. Pacing from completion
   * makes the idle time the host observes at least the gap, whatever the
   * latency was.
   */
  lastDoneAt: number | null;
  /** Consecutive failures, reset by any success. */
  failures: number;
}

/** Errors that mean the host itself is the problem, and so earn a backoff. */
function isHostFailure(error: AppError): boolean {
  return (
    error.code === "E_FETCH_FAILED" ||
    error.code === "E_FETCH_TIMEOUT" ||
    error.code === "E_FETCH_TOO_LARGE"
  );
}

function cancelled(target: FetchTarget): AppError {
  return appError("E_CANCELLED", "the fetch was cancelled", {
    reason: "cancelled",
    target: target.url,
  });
}

export function createPoliteFetcher(options: PoliteFetcherOptions): PoliteFetcher {
  const policy: PolitenessDefaults = { ...DEFAULT_POLITENESS, ...options.policy };
  const backoff = policy.backoffMs.length === 0 ? [0] : policy.backoffMs;
  const hosts = new Map<string, HostState>();
  const tails = new Map<string, Promise<void>>();

  // Six sockets, counted by the same cancellable semaphore the model slots use, so
  // a run cancelled while queued for a socket stops now rather than when the
  // socket frees. A cap below one is not a policy, it is a stall: it is raised to
  // one and said out loud once.
  const capacity = Number.isInteger(policy.maxConcurrent) && policy.maxConcurrent >= 1 ? policy.maxConcurrent : 1;
  if (capacity !== policy.maxConcurrent) {
    options.warn?.("maxConcurrent must be a whole number from 1; using 1", {
      maxConcurrent: String(policy.maxConcurrent),
    });
  }

  const slots = createSemaphore(capacity);
  if (!slots.ok) {
    // Unreachable: the capacity above is validated. Throwing here would be a
    // construction-time lie about a fetch, so the error is surfaced as the
    // fetcher's own answer instead.
    const refused = slots.error;

    return {
      fetch: () => Promise.resolve(err(refused)),
      started: () => 0,
    };
  }

  const sockets = slots.value;

  let started = 0;

  if (!policy.respectRobots) {
    // Said once, at construction: a per-request warning is a log flood whose only
    // reader is whoever forgot they turned it off.
    options.warn?.("robots.txt is not being read: respectRobots is off", {
      respect_robots: false,
    });
  }

  function stateOf(origin: string): HostState {
    const existing = hosts.get(origin);

    if (existing !== undefined) {
      return existing;
    }

    const fresh: HostState = { lastDoneAt: null, failures: 0 };
    hosts.set(origin, fresh);

    return fresh;
  }

  /** One host's turn at a time, in arrival order. */
  async function inHostTurn<T>(origin: string, work: () => Promise<T>): Promise<T> {
    const previous = tails.get(origin) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = previous.then(() => gate);

    tails.set(origin, current);
    await previous;

    try {
      return await work();
    } finally {
      release();
      if (tails.get(origin) === current) {
        tails.delete(origin);
      }
    }
  }

  /** The robots verdict, or the refusal it came with. Holds a socket so the cap counts it. */
  async function verdictFor(
    target: FetchTarget,
    signal: AbortSignal | undefined,
  ): Promise<Result<{ crawlDelayMs: number | null; skip: AppError | null; fromCache: boolean }, AppError>> {
    const held = await sockets.acquire(signal);
    if (!held.ok) {
      return held;
    }

    let verdict: Awaited<ReturnType<RobotsPolicy["check"]>>;
    try {
      verdict = await options.robots.check(target, signal);
    } finally {
      held.value();
    }

    if (!verdict.ok) {
      return verdict;
    }

    return {
      ok: true,
      value: {
        crawlDelayMs: verdict.value.allowed ? verdict.value.crawlDelayMs : null,
        skip: robotsSkipError(target, verdict.value),
        fromCache: verdict.value.fromCache,
      },
    };
  }

  async function pace(
    origin: string,
    target: FetchTarget,
    signal: AbortSignal | undefined,
    pageLimits?: Partial<FetchPolicy>,
  ): Promise<Result<FetchedPage, AppError>> {
    const state = stateOf(origin);
    let crawlDelayMs: number | null = null;

    if (policy.respectRobots) {
      // robots.txt is a request to this host too. Its start counts as the last
      // one, so the page that follows respects the gap instead of landing on
      // the host's heels.
      const decided = await verdictFor(target, signal);

      if (!decided.ok || !decided.value.fromCache) {
        // A refused or uncached check was a request to this host; it counts as
        // the last thing that happened here either way.
        state.lastDoneAt = options.clock.now();
      }

      if (!decided.ok) {
        return decided;
      }

      if (decided.value.skip !== null) {
        return err(decided.value.skip);
      }

      crawlDelayMs = decided.value.crawlDelayMs;
    }
    const gapMs = Math.max(policy.hostGapMs, crawlDelayMs ?? 0);
    const sinceLast =
      state.lastDoneAt === null ? Number.POSITIVE_INFINITY : options.clock.now() - state.lastDoneAt;
    const owed =
      state.failures === 0
        ? 0
        : (backoff[Math.min(state.failures, backoff.length) - 1] ?? 0);

    // One wait that satisfies both promises: the gap since the last request,
    // and the penalty for the last failure. Whichever is longer is the one that
    // has to pass.
    const delay = Math.max(gapMs - sinceLast, owed, 0);

    if (delay > 0 && !(await options.clock.sleep(delay, signal))) {
      return err(cancelled(target));
    }

    let page: Result<FetchedPage, AppError>;

    // The wait for a socket is cancellation's too: a run that stopped does not get
    // to keep a queued request alive until someone else finishes.
    const held = await sockets.acquire(signal);
    if (!held.ok) {
      return held;
    }

    // Counted once the socket is held: a request that was cancelled while queued
    // never started, and `started()` is what the metrics report as traffic.
    started += 1;

    try {
      page = await fetchPage(options.port, target, {
        ...options.fetchPolicy,
        // The round's budget wins over the gate's configured page limits, and only
        // for the call that asked: a page given five seconds is a page that fits
        // the round, and the next round starts from the configured fifteen again.
        ...pageLimits,
        ...(signal === undefined ? {} : { signal }),
      });
    } finally {
      held.value();
      state.lastDoneAt = options.clock.now();
    }

    if (page.ok) {
      state.failures = 0;

      return page;
    }

    if (isHostFailure(page.error)) {
      state.failures += 1;
    }

    return page;
  }

  async function fetch(
    target: FetchTarget,
    signal?: AbortSignal,
    pageLimits?: Partial<FetchPolicy>,
  ): Promise<Result<FetchedPage, AppError>> {
    if (signal?.aborted === true) {
      return err(cancelled(target));
    }

    const origin = new URL(target.url).origin;

    return inHostTurn(origin, () => pace(origin, target, signal, pageLimits));
  }

  return { fetch, started: () => started };
}
