import type { ServerResponse } from "node:http";

import type { RunFrame, RunFrameEvent, RunFrameHeartbeat } from "@msa/core";

/**
 * The bytes of a Server-Sent Event, and the only place that knows them.
 *
 * `id` is the event's `seq`, so a client that reconnects with `Last-Event-ID`
 * is asking for "everything after this point in the log" — the stream's order is
 * the log's order by construction (ADR-0008). An error frame has no bytes: there
 * is no polite way to say "the store went away" inside the event format, so
 * {@link streamFrames} destroys the connection instead of encoding it.
 *
 * A frame is deliberately **unnamed**: no `event:` line. A named frame is delivered
 * only to a listener registered for that exact name, and the page listens for
 * `message` — which is what an `EventSource` fires for a frame that carries just
 * `data:`. The alternative, registering one listener per event type in the page, is a
 * list that every future type must remember to extend; the type already travels inside
 * the envelope, and the client's schema is what reads it.
 */
export function sseBytes(frame: RunFrameEvent | RunFrameHeartbeat): string {
  return frame.kind === "heartbeat"
    ? ": heartbeat\n\n"
    : `id: ${String(frame.seq)}\ndata: ${frame.data}\n\n`;
}

export const SSE_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/event-stream; charset=utf-8",
  // A cached event stream is a stream that lies about what happened.
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  // nginx buffers proxied responses by default; this is the header that stops it.
  "x-accel-buffering": "no",
};

/**
 * Whatever the frames go to. `reply.raw` is one; a test's fake is another, which
 * is how the backpressure path gets exercised without a socket that refuses to
 * read.
 */
export interface SseSink {
  /** `false` means the buffer is full — the client is not keeping up. */
  write(chunk: string): boolean;
  /** Resolves when the sink can take more; rejects when it never will. */
  drained(signal: AbortSignal): Promise<void>;
  destroy(): void;
}

export type SseOutcome = "ended" | "cancelled" | "failed";

/** A function, so the check survives a narrowing from the previous loop iteration. */
function gone(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** `reply.raw` as a sink: the socket's own writes and the socket's own backpressure. */
export function responseSink(raw: ServerResponse): SseSink {
  return {
    write: (chunk) => raw.write(chunk),

    drained: (signal) =>
      new Promise<void>((resolve, reject) => {
        const settle = (outcome: "drain" | "gone"): void => {
          cleanup();

          if (outcome === "drain") {
            resolve();
          } else {
            reject(new Error("the client went away"));
          }
        };

        // A socket that closed, errored, or was aborted by the route will never
        // drain: waiting for it is how this process would hold a dead stream open.
        function cleanup(): void {
          raw.off("drain", onDrain);
          raw.off("close", onGone);
          raw.off("error", onGone);
          signal.removeEventListener("abort", onAbort);
        }

        const onDrain = (): void => {
          settle("drain");
        };
        const onGone = (): void => {
          settle("gone");
        };
        const onAbort = (): void => {
          settle("gone");
        };

        raw.once("drain", onDrain);
        raw.once("close", onGone);
        raw.once("error", onGone);
        signal.addEventListener("abort", onAbort, { once: true });
      }),

    destroy: () => {
      raw.destroy();
    },
  };
}

/**
 * Frames in, bytes out, until one side gives up.
 *
 * Nothing is queued: when `write` reports backpressure the stream waits for
 * `drain` instead of piling frames into a buffer a slow client will never empty,
 * and when the sink or the peer is gone the connection is destroyed rather than
 * kept open as a growing queue. A dropped client costs a reconnect and a
 * `Last-Event-ID`; a buffered one costs memory the process cannot get back.
 */
export async function streamFrames(
  frames: AsyncIterable<RunFrame>,
  sink: SseSink,
  signal: AbortSignal,
): Promise<SseOutcome> {
  try {
    for await (const frame of frames) {
      if (gone(signal)) {
        return "cancelled";
      }

      // The watch gave up: the run's log is no longer readable, so there is nothing
      // left to send and no frame that would honestly stand for the failure.
      if (frame.kind === "error") {
        sink.destroy();

        return "failed";
      }

      let accepted: boolean;
      try {
        accepted = sink.write(sseBytes(frame));
      } catch {
        sink.destroy();

        return "failed";
      }

      if (!accepted) {
        try {
          await sink.drained(signal);
        } catch {
          sink.destroy();

          return gone(signal) ? "cancelled" : "failed";
        }
      }
    }

    return "ended";
  } catch {
    // A failing store mid-stream is not something a client can be told politely:
    // the connection is the only way left to say "this is over".
    sink.destroy();

    return "failed";
  }
}
