import { RunEventSchema } from "@msa/core/browser";
import type { RunEvent } from "@msa/core/browser";

import { fromSnapshot, reduce } from "./reducer";
import type { LiveState } from "./reducer";

/**
 * Following a run: a snapshot, then a stream, folded into one timeline.
 *
 * Three decisions, each of which is a failure mode avoided rather than a feature added:
 *
 * - **The snapshot comes first, the stream second.** `/runs/:id` hands over the whole
 *   log; the stream resumes from that cursor via `Last-Event-ID`, which the browser
 *   sets itself. So the page renders the past immediately and appends only what is
 *   new — nothing is replayed, nothing is guessed.
 * - **A run that is already final never opens a stream.** The server answers
 *   `200 + immediate EOF` for a finished run (see `watchRun`), and `EventSource`
 *   reads EOF as a disconnect and retries: one page left open on an old run would
 *   be a request every few seconds, forever. The snapshot is the evidence that
 *   there is nothing to follow.
 * - **Giving up is a state, not a silence.** After {@link MAX_ERRORS} consecutive
 *   failures the stream is closed and the caller is told — a banner that says "stopped
 *   retrying, click to reconnect" is honest, whereas a page that keeps a dead session
 *   looking live is not.
 *
 * Frames are parsed with `RunEventSchema` — the same schema `/runs/:id` is validated
 * with — because the wire carries the whole event, envelope and payload. A frame that
 * does not parse is a *bad frame*, not a disconnect: it is counted, the stream stays
 * open, and the next frame may well be fine.
 */

/** Failures in a row before the follower stops trying. */
export const MAX_ERRORS = 5;

export type LiveKind = "open" | "gaveUp" | "closed";

/** What the follower is doing, for the banner. */
export interface LiveStatus {
  readonly kind: LiveKind;
  /** Frames this follower folded into the timeline. */
  readonly received: number;
  /** Frames that arrived and did not parse. Counted apart from `errors`. */
  readonly badFrames: number;
  /** `onerror` calls, which are what the give-up threshold counts. */
  readonly errors: number;
}

export interface LiveView {
  readonly state: LiveState;
  readonly status: LiveStatus;
}

/**
 * The only shape used of `EventSource`, so a fake is an object literal.
 *
 * The listener takes `unknown` rather than a `MessageEvent`: `Event` is assignable to
 * `unknown` but not the reverse, so this signature is exactly what the DOM's
 * `addEventListener` accepts. That is why {@link browserSource} needs no cast, and why
 * a fake is a one-line object instead of a shim.
 */
export interface LiveSource {
  addEventListener(type: "message" | "error", listener: (event: unknown) => void): void;
  close(): void;
}

/**
 * The browser's `EventSource`, narrowed to {@link LiveSource}.
 *
 * The translation happens here, once: the DOM hands listeners an `Event`, whose `data`
 * belongs to `MessageEvent`. Reading it is {@link dataOf}'s job rather than a cast's,
 * because a cast would be a promise the browser can break and a guard is a check it
 * cannot.
 */
export function browserSource(url: string): LiveSource {
  const source = new EventSource(url);

  return {
    addEventListener: (type: "message" | "error", listener: (event: unknown) => void): void => {
      source.addEventListener(type, listener);
    },
    close: (): void => {
      source.close();
    },
  };
}

/** A frame's `data`, or `null` when the thing handed to the listener is not a frame. */
function dataOf(frame: unknown): string | null {
  if (typeof frame !== "object" || frame === null || !("data" in frame)) {
    return null;
  }

  return typeof frame.data === "string" ? frame.data : null;
}

export interface FollowRequest {
  readonly snapshot: { readonly events: readonly RunEvent[]; readonly lastSeq: number };
  /** The stream's address for a given cursor. `Last-Event-ID` is set by the browser. */
  readonly url: (cursor: number) => string;
  /** How a source is made. In a page: {@link browserSource}. In a test: a fake. */
  readonly open: (url: string) => LiveSource;
  /** Called once with the snapshot, then on every accepted frame and every state change. */
  readonly onChange: (view: LiveView) => void;
  /** Defaults to {@link MAX_ERRORS}. */
  readonly maxErrors?: number;
}

export interface Follower {
  /** Stops listening. Idempotent, and safe to call from a React effect's cleanup. */
  readonly stop: () => void;
  /** The latest view, for a caller that mounted after the first frame arrived. */
  readonly view: () => LiveView;
}

export function follow(request: FollowRequest): Follower {
  const maxErrors = request.maxErrors ?? MAX_ERRORS;

  let state = fromSnapshot(request.snapshot);
  let status: LiveStatus = { kind: state.closed ? "closed" : "open", received: 0, badFrames: 0, errors: 0 };
  let session: LiveSource | null = null;
  let stopped = false;

  function publish(): void {
    if (!stopped) {
      request.onChange({ state, status });
    }
  }

  function end(kind: LiveKind): void {
    if (status.kind !== "open") {
      return;
    }

    status = { ...status, kind };
    session?.close();
    session = null;
    publish();
  }

  function stop(): void {
    stopped = true;
    session?.close();
    session = null;
  }

  publish();

  // Nothing to follow: the log already ends in a terminal status. Opening a stream
  // would earn an immediate EOF, which the browser treats as a disconnect and retries.
  if (state.closed) {
    return { stop, view: () => ({ state, status }) };
  }

  const source = request.open(request.url(state.lastSeen));

  source.addEventListener("message", (frame) => {
    if (stopped || status.kind !== "open") {
      return;
    }

    const data = dataOf(frame);
    const event = data === null ? null : parseFrame(data);

    if (event === null) {
      status = { ...status, badFrames: status.badFrames + 1 };
      publish();

      return;
    }

    const next = reduce(state, event);
    if (next === state) {
      // A frame at or below the cursor: the snapshot already had it. Silence is right —
      // it is not news, and it is not an error either.
      return;
    }

    state = next;
    status = { ...status, received: status.received + 1 };

    if (state.closed) {
      end("closed");
    } else {
      publish();
    }
  });

  source.addEventListener("error", () => {
    if (stopped || status.kind !== "open") {
      return;
    }

    status = { ...status, errors: status.errors + 1 };

    if (status.errors >= maxErrors) {
      end("gaveUp");
    } else {
      publish();
    }
  });

  session = source;

  return { stop, view: () => ({ state, status }) };
}

/** A frame's `data` as an event, or `null` when it is not one. */
function parseFrame(data: string): RunEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    // `{"type":` in the middle of a truncated stream is not JSON, and it is not the
    // end of the stream either: the next frame is somebody else's.
    return null;
  }

  const event = RunEventSchema.safeParse(parsed);

  return event.success ? event.data : null;
}
