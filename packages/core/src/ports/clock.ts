/**
 * Time, as the application needs it: a reading, and a way to wait.
 *
 * Both are ports because both are things a test must be able to fake without
 * sleeping. The politeness gate's whole behaviour is "how long did I wait", and
 * a suite that answers that by actually waiting 300 ms twenty times is a suite
 * nobody runs.
 */
export interface Clock {
  /** Milliseconds since the epoch, the same clock every timestamp in a run uses. */
  now(): number;

  /**
   * Resolves `true` once at least `ms` have passed, or `false` the moment
   * `signal` aborts. An interrupted wait is not an error — it is the caller's
   * request to stop, and the caller knows what that means.
   */
  sleep(ms: number, signal?: AbortSignal): Promise<boolean>;
}
