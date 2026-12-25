/**
 * Two renderings of one instant, because a table column and a `datetime` attribute
 * want different things.
 *
 * UTC, always. The read face shows numbers that came off a log written by a server
 * that may be on another host; printing them in the browser's local zone would make
 * two people looking at the same run disagree about when it started. The column
 * header says `(UTC)` and `iso` carries the unambiguous form.
 */
export interface Instant {
  /** `2026-01-02T03:04:05.000Z` — what a `<time datetime>` carries. */
  readonly iso: string;
  /** `2026-01-02 03:04:05` — what a person reads. */
  readonly text: string;
}

export function formatInstant(epochMs: number): Instant {
  const iso = new Date(epochMs).toISOString();

  return { iso, text: iso.slice(0, 19).replace("T", " ") };
}
