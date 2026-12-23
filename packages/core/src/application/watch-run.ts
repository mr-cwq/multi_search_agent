import { canonicalJson } from "../domain/canonical-json.js";
import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import type { RunEventPayload, RunSnapshot } from "../domain/run-event.js";
import { ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import { RUN_TRANSITIONS } from "../domain/status.js";
import type { RunStatus } from "../domain/status.js";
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
  /** The `event:` of the frame: the payload's own type. */
  readonly type: RunEventPayload["type"];
  /** The `data:` of the frame: the payload, canonically encoded. */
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

/** A terminal status is one with nowhere left to go, read off the run machine itself. */
function isTerminal(status: RunStatus): boolean {
  return RUN_TRANSITIONS[status].length === 0;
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
  return payload.type === "run.status" && isTerminal(payload.status);
}

function frameOf(payload: RunEventPayload, seq: number): Result<RunFrameEvent, AppError> {
  const data = canonicalJson(payload);

  return data.ok ? ok({ kind: "event", seq, type: payload.type, data: data.value }) : data;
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

      const frame = frameOf(event.payload, event.seq);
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
  return isTerminal(snapshot.run.status) && cursor >= snapshot.lastSeq;
}
