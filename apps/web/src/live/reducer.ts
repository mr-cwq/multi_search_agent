import { isTerminalStatus } from "@msa/core/browser";
import type { RunEvent } from "@msa/core/browser";

/**
 * The timeline's whole update rule, as a pure function.
 *
 * A page that follows a run has three sources of events — the snapshot it loaded,
 * the stream it opened, and the reconnect it did after the stream gave up — and
 * two of them routinely overlap: a stream read from `Last-Event-ID` repeats what
 * the snapshot already had whenever the client's cursor was behind. So the rule
 * cannot be "append what arrives"; it has to be "append what has not been seen", and
 * that is one comparison because `seq` is dense and 1-based per run.
 *
 * Nothing here touches React, a timer, or `EventSource`: it is a fold over
 * `RunEvent`, so the five behaviours worth arguing about (out of order, duplicate,
 * late, overlapping, no-terminal) are unit tests instead of a browser session. The
 * stream itself lives beside this file in `follow.ts`.
 *
 * A refusal returns the state it was given, not a copy of it. That is not a
 * shortcut: an unchanged reference is how a React view knows there is nothing to
 * re-render, and copying would make every duplicate frame a full timeline repaint.
 */

/** The timeline and what it knows, without which frame may follow. */
export interface LiveState {
  /** Every event accepted so far, in `seq` order. */
  readonly events: readonly RunEvent[];
  /** The highest `seq` that has been accepted — the cursor the next frame must beat. */
  readonly lastSeen: number;
  /**
   * A terminal status has arrived, so the log is complete.
   *
   * Set by the event, never by the stream closing: a stream that ends without a
   * terminal event means the page stopped listening early, not that the run finished.
   */
  readonly closed: boolean;
}

/**
 * A `run.status` carrying a terminal status, per core's own table.
 *
 * The status set is shared (`isTerminalStatus`), not re-listed here, because the
 * day a status is added the page must not have its own opinion about whether it
 * ends a run. `apps/web/test/live-reducer.test.ts` walks `RUN_STATUSES` to prove
 * this predicate and the table agree.
 */
export function isTerminalEvent(event: RunEvent): boolean {
  return event.payload.type === "run.status" && isTerminalStatus(event.payload.status);
}

/**
 * What a snapshot from `GET /runs/:id` means.
 *
 * `closed` is decided here as well as by later frames: a run that already ended
 * arrives from the API already final, and opening a stream for it would earn
 * `200 + immediate EOF`, which `EventSource` reads as a disconnect and retries
 * forever. The snapshot is the evidence that there is nothing left to follow.
 *
 * `lastSeen` takes the larger of the store's high-water mark and the last event's
 * `seq`. They agree in practice, but if the log were every so slightly trimmed the
 * page would otherwise replay from too far back — and the reducer would then refuse
 * legitimate frames against a cursor of its own invention.
 */
export function fromSnapshot(snapshot: {
  readonly events: readonly RunEvent[];
  readonly lastSeq: number;
}): LiveState {
  const lastEventSeq = snapshot.events.reduce((max, event) => Math.max(max, event.seq), 0);

  return {
    events: snapshot.events,
    lastSeen: Math.max(snapshot.lastSeq, lastEventSeq),
    closed: snapshot.events.some((event) => isTerminalEvent(event)),
  };
}

/** An empty timeline, for a follow that starts before the snapshot has landed. */
export const EMPTY: LiveState = { events: [], lastSeen: 0, closed: false };

/**
 * One frame, folded in.
 *
 * Two refusals and no buffering: a frame at or below the cursor is one the page
 * has already seen (the overlap between a snapshot and a stream that resumed
 * slightly behind it), and a frame after a terminal event is a straggler from a
 * timeline that is finished. Neither is worth keeping — the log is dense, so
 * anything genuinely missed will arrive as a `seq` the cursor has not passed.
 */
export function reduce(state: LiveState, frame: RunEvent): LiveState {
  if (state.closed || frame.seq <= state.lastSeen) {
    return state;
  }

  return {
    events: [...state.events, frame],
    lastSeen: frame.seq,
    closed: isTerminalEvent(frame),
  };
}
