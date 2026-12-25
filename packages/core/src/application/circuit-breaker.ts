import type { SearchIdentity } from "../ports/search.js";

/**
 * One source's circuit, for the length of one run.
 *
 * A provider that has failed three times in a row is not failing at this query:
 * it is down, or it has spent the key, and the four queries still queued behind
 * this one would each cost a timeout to learn the same thing. So the run keeps a
 * count per source and endpoint, and once the count reaches the threshold it stops
 * dialling — not for the rest of this query list only, but for the rest of the run,
 * because a transport that is down at round one is still down at round two.
 *
 * **Consecutive, not cumulative.** One success — even an empty one — clears the
 * count. A source with a flaky tail (fail, answer, fail, answer) is serving the run
 * and should keep being asked; only a run of failures with nothing in between is a
 * source that has stopped answering.
 *
 * **Nothing here decides what a skip means.** Whether an opened circuit becomes a
 * `round_failed`, a degrade, or simply one fewer query is the retrieval's call and
 * the scheduler's; this module answers "may I dial this source" and nothing else,
 * which is why it needs no clock, no store and no logger.
 *
 * State lives in one instance, and one instance lives as long as one run's wiring
 * does. That is the whole scope of the promise the ticket makes: a circuit is a
 * fact about *this* run, and a second run — a resume in a new process — starts with
 * a source nobody has failed yet.
 */

/** How many consecutive failures a source is allowed before the run stops asking. */
export const CIRCUIT_FAILURE_THRESHOLD = 3;
export interface CircuitBreaker {
  /** Whether this source may be dialled right now. */
  allow(key: string): boolean;

  /** The source answered: whatever run of failures it had is over. */
  succeeded(key: string): void;

  /** The source failed in transport. Three in a row opens the circuit. */
  failed(key: string): void;
}

export function createCircuitBreaker(
  threshold: number = CIRCUIT_FAILURE_THRESHOLD,
): CircuitBreaker {
  // A threshold below one would open the circuit before it ever closed, which is
  // not a policy: it is a broken construction, so the reviewed default stands.
  const limit = Number.isInteger(threshold) && threshold >= 1 ? threshold : CIRCUIT_FAILURE_THRESHOLD;
  const failures = new Map<string, number>();

  return {
    allow: (key: string): boolean => (failures.get(key) ?? 0) < limit,

    succeeded: (key: string): void => {
      failures.delete(key);
    },

    failed: (key: string): void => {
      // Counted even while open: the counter is a fact about the source, and an
      // arithmetic that stopped at the threshold would make a later `succeeded`
      // (from a query already in flight) look like it cleared a healthy run.
      failures.set(key, (failures.get(key) ?? 0) + 1);
    },
  };
}

/**
 * A source that can be guarded: the key its failures are counted under, and the
 * identity a skip is reported with.
 *
 * The three travel together everywhere a circuit is consulted, which is why they
 * are one value rather than three locals a caller has to keep in step. `null` is
 * the honest answer for a port that cannot name itself: there is no key to count,
 * so there is no circuit, and the caller needs one check rather than three.
 */
export interface KeyedCircuit {
  readonly identity: SearchIdentity;
  readonly key: string;
  readonly breaker: CircuitBreaker;
}

/** The guard for a port, or `null` when either half of it is missing. */
export function keyedCircuitOf(
  identity: SearchIdentity | undefined,
  breaker: CircuitBreaker | undefined,
): KeyedCircuit | null {
  if (identity === undefined || breaker === undefined) {
    return null;
  }

  return { identity, key: circuitKeyOf(identity), breaker };
}

/**
 * The key a circuit is kept under: the vendor and the address it is dialled at.
 *
 * Both halves are load-bearing. Two endpoints of one vendor are two ways to be
 * down — a proxy that is refusing says nothing about the origin behind it — and
 * one endpoint serving two vendors would be one circuit for two independent
 * companies. The separator is a character neither half can be: a URL never holds
 * a bare newline, so a `source` that happened to end like an endpoint cannot
 * collide with another pair.
 */
export function circuitKeyOf(identity: SearchIdentity): string {
  return `${identity.source}\n${identity.endpoint}`;
}
