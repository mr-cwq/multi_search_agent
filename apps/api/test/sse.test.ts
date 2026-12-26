import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import type { RunFrame, RunFrameEvent } from "@msa/core";

import { sseBytes, streamFrames } from "../src/sse.js";
import type { SseSink } from "../src/sse.js";

/**
 * The wire, and what happens to it when the reader stops reading.
 *
 * A sink that refuses every write is the only honest way to test backpressure:
 * a real slow client is a timing race, and a fake one is a decision the suite
 * makes once.
 */

const EVENT: RunFrameEvent = {
  kind: "event",
  seq: 7,
  data: '{"type":"run.status","status":"succeeded"}',
};

function fakeSink(overrides: Partial<SseSink> & { readonly written?: string[] }): SseSink & { readonly chunks: string[] } {
  const chunks = overrides.written ?? [];

  return {
    chunks,
    write: (chunk) => {
      chunks.push(chunk);

      return true;
    },
    drained: () => Promise.resolve(),
    destroy: () => {
      throw new Error("destroy should not have been called");
    },
    ...overrides,
  };
}

/** Exactly these frames, then the end. No timer and no generator machinery. */
function frames(...list: readonly RunFrame[]): AsyncIterable<RunFrame> {
  let index = 0;

  return {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<RunFrame, void>> => {
        const frame = list[index];
        index += 1;

        return Promise.resolve(
          frame === undefined ? { done: true, value: undefined } : { done: false, value: frame },
        );
      },
    }),
  };
}

/** One frame, then the source itself breaks — a store that goes away mid-stream. */
function framesThenFail(frame: RunFrame, error: Error): AsyncIterable<RunFrame> {
  let sent = false;

  return {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<RunFrame, void>> => {
        if (sent) {
          return Promise.reject(error);
        }

        sent = true;

        return Promise.resolve({ done: false, value: frame });
      },
    }),
  };
}

describe("a frame on the wire", () => {
  it("carries its seq as the id and the whole event as data, and names no event", () => {
    // No `event:` line: an unnamed frame is the only kind `EventSource` delivers to a
    // `message` listener, which is the one the page registers.
    expect(sseBytes(EVENT)).toBe('id: 7\ndata: {"type":"run.status","status":"succeeded"}\n\n');
    expect(sseBytes(EVENT).includes("event: ")).toBe(false);
  });

  it("says nothing but that it is still there", () => {
    expect(sseBytes({ kind: "heartbeat", at: 1766400000000 })).toBe(": heartbeat\n\n");
  });
});

describe("streaming frames to a sink", () => {
  it("writes every frame when the reader keeps up", async () => {
    const sink = fakeSink({});

    const outcome = await streamFrames(frames(EVENT, { kind: "heartbeat", at: 1 }), sink, new AbortController().signal);

    expect(outcome).toBe("ended");
    expect(sink.chunks).toEqual([sseBytes(EVENT), ": heartbeat\n\n"]);
  });

  it("drops the connection rather than buffering for a client that never drains", async () => {
    const signal = new AbortController().signal;
    const destroyed: string[] = [];
    const sink = fakeSink({
      write: () => false,
      drained: () => Promise.reject(new Error("closed")),
      destroy: () => {
        destroyed.push("destroyed");
      },
    });

    const outcome = await streamFrames(frames(EVENT), sink, signal);

    // One frame offered, refused, and then the socket is gone: nothing is queued
    // for a reader that has stopped reading.
    expect(outcome).toBe("failed");
    expect(destroyed).toEqual(["destroyed"]);
  });

  it("calls a refused write during a cancellation a cancellation, not a failure", async () => {
    const controller = new AbortController();
    const destroyed: string[] = [];
    const sink = fakeSink({
      write: () => {
        controller.abort();

        return false;
      },
      drained: () => Promise.reject(new Error("closed")),
      destroy: () => {
        destroyed.push("destroyed");
      },
    });

    const outcome = await streamFrames(frames(EVENT), sink, controller.signal);

    expect(outcome).toBe("cancelled");
    expect(destroyed).toEqual(["destroyed"]);
  });

  it("treats a write that throws as the end of the stream", async () => {
    const destroyed: string[] = [];
    const sink = fakeSink({
      write: () => {
        throw new Error("EPIPE");
      },
      destroy: () => {
        destroyed.push("destroyed");
      },
    });

    expect(await streamFrames(frames(EVENT), sink, new AbortController().signal)).toBe("failed");
    expect(destroyed).toEqual(["destroyed"]);
  });

  it("destroys the sink when the frames themselves fail", async () => {
    const destroyed: string[] = [];
    const sink = fakeSink({
      destroy: () => {
        destroyed.push("destroyed");
      },
    });
    const failing = framesThenFail(EVENT, new Error("the store went away"));

    expect(await streamFrames(failing, sink, new AbortController().signal)).toBe("failed");
    expect(destroyed).toEqual(["destroyed"]);
  });

  it("stops before the first write when the client is already gone", async () => {
    const controller = new AbortController();
    controller.abort();
    const sink = fakeSink({});

    const outcome = await streamFrames(frames(EVENT), sink, controller.signal);

    expect(outcome).toBe("cancelled");
    expect(sink.chunks).toEqual([]);
    assert.ok(true);
  });
});
