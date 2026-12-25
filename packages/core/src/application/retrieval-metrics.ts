import type { AppErrorCode } from "../domain/errors.js";

/**
 * What the retrieval loop tells the outside world about itself.
 *
 * The interface takes numbers and codes, never label strings: which counter and
 * which label value an event becomes is decided in `observability`, where the
 * whitelist of values lives. That keeps the use case free of exposition
 * vocabulary and means a new label value cannot be introduced from here.
 *
 * Every method is optional in practice — a test that does not assert metrics
 * passes {@link NO_RETRIEVAL_METRICS} — but the shape is fixed, because a caller
 * that forgets one is a caller with a blind spot.
 */
export interface RetrievalMetrics {
  /** One per query the rewriter asked for, with the number of hits that came back. */
  sourceHit(hits: number): void;

  /** One per query the source failed to answer, with the code it failed under. */
  sourceFail(code: AppErrorCode): void;

  /** One per query the circuit refused to send: the source is down, not failing. */
  sourceCircuitOpen(): void;

  /** Decoded bytes of a page that made it through the fetch gates to extraction. */
  fetchBytes(bytes: number): void;

  /**
   * The passages this retrieval kept, and the passages that were lost because
   * their page turned out to be a near-duplicate of one already kept.
   */
  evidence(kept: number, nearDuplicates: number): void;
}

/** Records nothing. For callers with no registry, and for suites about other things. */
export const NO_RETRIEVAL_METRICS: RetrievalMetrics = {
  sourceHit: () => undefined,
  sourceFail: () => undefined,
  sourceCircuitOpen: () => undefined,
  fetchBytes: () => undefined,
  evidence: () => undefined,
};
