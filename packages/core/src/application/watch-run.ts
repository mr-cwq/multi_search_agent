import { canonicalJson } from "../domain/canonical-json.js";
import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import type { RunEvent, RunEventPayload, RunSnapshot } from "../domain/run-event.js";
import { ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import { isTerminalStatus } from "../domain/status.js";
import type { Clock } from "../ports/clock.js";
import type { RunStore } from "../ports/run-store.js";

/**
 * Watching a run from outside the process that is running it (ADR-0008).
 *
 * The stream is the log, read forward from a cursor. `seq` is dense and 1-based
 * per run, so "everything after what the client already has" is one comparison
 * and the ordering of the stream is the ordering of the log — not a coincidence
 * this file arranges, a property it inherits. That is what lets a disconnected
 * client come back with `Last-Event-ID` and miss nothing and repeat nothing.
 *
 * Three facts live here rather than in the HTTP layer: when a frame is due, when
 * a heartbeat stands in for one, and when the run is over. The HTTP layer only
 * turns frames into bytes, so the cadence is testable without a socket or a real
 * fifteen seconds.
 */

/** How often a silent stream says it is still there. */
export const HEARTBEAT_MS = 15_000;

/** How long to wait between looks at the log when nothing is being written. */
export const POLL_MS = 250;

export interface RunFrameEvent {
  readonly kind: "event";
  /** The `id:` of the frame, and the cursor a reconnecting client sends back. */
  readonly seq: number;
  /**
   * The `data:` of the frame: the **whole** event, canonically encoded.
   *
   * Not the payload alone. A page draws its timeline with `describeEvent`, which
   * prints the event's `at` and uses its envelope; a payload-only frame would force
   * the browser to invent an `at` of its own, and a page that prints a time nobody
   * measured is worse than a page that prints no time. The envelope also makes the
   * stream and `GET /runs/:id` speak the same shape, so a client validates a frame
   * and a list of events with one schema.
   *
   * The frame carries no `type` of its own, and the wire writes no `event:` line.
   * That is a decision with a bug behind it: frames named `event: run.created` reach
   * only listeners registered for that exact name, and a browser client listening for
   * `message` — the one an `EventSource` always fires for unnamed frames — receives
   * nothing at all. The type is already inside the envelope, where the schema reads
   * it, so naming the frame would be a second copy of one fact and a listener that
   * every new event type must remember to register.
   */
  readonly data: string;
}

export interface RunFrameHeartbeat {
  readonly kind: "heartbeat";
  readonly at: number;
}

/**
 * The stream cannot continue, and says so as its last frame.
 *
 * The application layer does not throw (a guard enforces it), and an `AsyncGenerator`
 * has no `Result` to return, so the failure travels in-band: the consumer sees an
 * error frame, which is what lets it tell "the run is over" from "the watch broke"
 * and destroy the connection instead of closing it politely.
 */
export interface RunFrameError {
  readonly kind: "error";
  readonly error: AppError;
}

export type RunFrame = RunFrameEvent | RunFrameHeartbeat | RunFrameError;

export interface WatchRunDeps {
  readonly runs: RunStore;
  readonly clock: Clock;
}

export interface WatchRunOptions {
  /** The client's `Last-Event-ID`: start after this `seq`. Absent means from the beginning. */
  readonly lastEventId?: number | undefined;
  /** Defaults to {@link HEARTBEAT_MS}. */
  readonly heartbeatMs?: number | undefined;
  /** Defaults to {@link POLL_MS}. */
  readonly pollMs?: number | undefined;
  /** The client went away. Nothing is buffered: the stream simply stops. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * A function, not an inline `signal?.aborted === true`: after the first check the
 * compiler has narrowed the property to `false`, so a second comparison looks
 * impossible. The client can go away at any point, so the check is made afresh.
 */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function terminalIn(payload: RunEventPayload): boolean {
  return payload.type === "run.status" && isTerminalStatus(payload.status);
}

function frameOf(event: RunEvent): Result<RunFrameEvent, AppError> {
  const data = canonicalJson(event);

  return data.ok ? ok({ kind: "event", seq: event.seq, data: data.value }) : data;
}

function broken(error: AppError): RunFrameError {
  return { kind: "error", error };
}

export async function* watchRun(
  runId: string,
  deps: WatchRunDeps,
  options: WatchRunOptions = {},
): AsyncGenerator<RunFrame, void, void> {
  const cursorStart = options.lastEventId ?? 0;
  if (!Number.isInteger(cursorStart) || cursorStart < 0) {
    yield broken(
      appError(
        "E_INPUT_INVALID_VALUE",
        `Last-Event-ID wants a sequence number from 0, got ${String(cursorStart)}`,
        { runId, lastEventId: String(cursorStart) },
      ),
    );

    return;
  }

  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const pollMs = options.pollMs ?? POLL_MS;
  let cursor = cursorStart;
  let wroteAt = deps.clock.now();

  for (;;) {
    if (aborted(options.signal)) {
      return;
    }

    const listed = deps.runs.listEvents(runId);
    if (!listed.ok) {
      yield broken(listed.error);

      return;
    }

    let sent = false;
    for (const event of listed.value) {
      if (event.seq <= cursor) {
        continue;
      }

      const frame = frameOf(event);
      if (!frame.ok) {
        yield broken(frame.error);

        return;
      }

      cursor = event.seq;
      wroteAt = deps.clock.now();
      sent = true;
      yield frame.value;

      // The last frame of a finished run is still a frame: it is written, and only
      // then does the stream end, so a client never learns the outcome by silence.
      if (terminalIn(event.payload) || aborted(options.signal)) {
        return;
      }
    }

    if (sent) {
      continue;
    }

    // Nothing new. A client that reconnects to a run which has since finished has
    // nothing left to wait for, and holding the connection open would be a stream
    // that can only ever heartbeat.
    const snapshot = deps.runs.getRun(runId);
    if (!snapshot.ok) {
      yield broken(snapshot.error);

      return;
    }

    if (finished(snapshot.value, cursor)) {
      return;
    }

    const idle = deps.clock.now() - wroteAt;
    if (idle >= heartbeatMs) {
      wroteAt = deps.clock.now();
      yield { kind: "heartbeat", at: wroteAt };
      continue;
    }

    const woke = await deps.clock.sleep(Math.min(pollMs, heartbeatMs - idle), options.signal);
    if (!woke) {
      return;
    }
  }
}

function finished(snapshot: RunSnapshot, cursor: number): boolean {
  return isTerminalStatus(snapshot.run.status) && cursor >= snapshot.lastSeq;
}
