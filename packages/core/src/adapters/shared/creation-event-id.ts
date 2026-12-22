/**
 * Derived rather than random, so a log rebuilt in another adapter (or replayed
 * into SQLite) has the same idempotency key for the same run. Both adapters
 * import it from here so the two cannot drift apart.
 */
export function creationEventId(runId: string): string {
  return `${runId}:run.created`;
}
