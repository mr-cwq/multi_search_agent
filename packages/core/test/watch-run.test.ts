import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { watchRun, HEARTBEAT_MS } from "../src/application/watch-run.js";
import type { RunFrame, WatchRunOptions } from "../src/application/watch-run.js";
import { appError } from "../src/domain/errors.js";
import type { RunEventDraft } from "../src/domain/run-event.js";
import { err } from "../src/domain/result.js";
import type { RunStatus } from "../src/domain/status.js";
import type { RunStore } from "../src/ports/run-store.js";
import { createFakeClock } from "./support/fake-clock.js";
import type { FakeClock } from "./support/fake-clock.js";

/**
 * The watcher, driven without a socket and without waiting: the clock is fake, so
 * "fifteen seconds of silence" costs one loop iteration and the suite asserts the
 * number instead of trusting a timer.
 */

const RUN_ID = "run_watch";

function statusDraft(eventId: string, status: RunStatus): RunEventDraft {
  return { eventId, at: 0, payload: { type: "run.status", status } };
}

interface Wired {
  readonly runs: RunStore;
  readonly clock: FakeClock;
}

/** A run that reached `status`, with one event per status it passed through. */
function wired(status: RunStatus): Wired {
  const runs = createMemoryRunStore();
  const clock = createFakeClock();

  const created = runs.createRun({
    id: RUN_ID,
    question: "how does fts5 rank",
    status: "queued",
    createdAt: clock.now(),
    constraints: { maxRounds: 2, budgetUsd: 0.3 },
  });
  assert.ok(created.ok);

  const path: readonly RunStatus[] = status === "succeeded" ? ["running", "succeeded"] : [status];
  for (const [index, step] of path.entries()) {
    const appended = runs.appendEvent(RUN_ID, {
      ...statusDraft(`ev_status_${String(index)}`, step),
      at: clock.now(),
    });
    assert.ok(appended.ok);
  }

  return { runs, clock };
}

async function collect(wiredRun: Wired, options: WatchRunOptions, take: number): Promise<RunFrame[]> {
  const frames: RunFrame[] = [];
  const stream = watchRun(RUN_ID, { runs: wiredRun.runs, clock: wiredRun.clock }, options);

  for await (const frame of stream) {
    frames.push(frame);
    if (frames.length >= take) {
      break;
    }
  }

  return frames;
}

describe("watching a run", () => {
  it("sends the whole log to a client that has seen none of it", async () => {
    const wiredRun = wired("succeeded");

    const frames = await collect(wiredRun, {}, 10);

    expect(frames.map((frame) => (frame.kind === "event" ? frame.seq : frame.kind))).toEqual([1, 2, 3]);
    expect(frames.every((frame) => frame.kind === "event")).toBe(true);
    const first = frames[0];
    assert.ok(first?.kind === "event");
    // A frame is `seq` and `data`, nothing else: it carries no `type` of its own, because
    // the wire writes no `event:` line (a named frame never reaches a `message` listener).
    expect(Object.keys(first).toSorted()).toEqual(["data", "kind", "seq"]);
    // The frame's `data` is the whole event, envelope and payload both: a client
    // needs `at` to print the line, and cannot invent one it was not sent.
    expect(JSON.parse(first.data)).toMatchObject({
      seq: 1,
      runId: RUN_ID,
      payload: { type: "run.created" },
    });
  });

  it("ends after the last frame of a finished run instead of heartbeating into the void", async () => {
    const wiredRun = wired("succeeded");

    const frames = await collect(wiredRun, {}, 10);

    // Three events, then the stream is over: `collect` would have needed a fourth
    // frame to stop early, and it got none.
    expect(frames).toHaveLength(3);
    const last = frames.at(-1);
    assert.ok(last?.kind === "event");
    expect(JSON.parse(last.data)).toMatchObject({
      seq: 3,
      payload: { type: "run.status", status: "succeeded" },
    });
  });

  it("resumes from Last-Event-ID with no repeat and no gap", async () => {
    const wiredRun = wired("succeeded");

    const frames = await collect(wiredRun, { lastEventId: 2 }, 10);

    expect(frames.map((frame) => (frame.kind === "event" ? frame.seq : frame.kind))).toEqual([3]);
  });

  it("closes at once when a finished run has nothing left to send", async () => {
    const wiredRun = wired("succeeded");

    const frames = await collect(wiredRun, { lastEventId: 3 }, 10);

    expect(frames).toEqual([]);
    // Not one poll: a client that already has the end of the log is not made to
    // wait for a frame that can never come.
    expect(wiredRun.clock.waits).toEqual([]);
  });

  it("beats once per heartbeat window while the run is still going, and says when", async () => {
    const wiredRun = wired("running");
    const startedAt = wiredRun.clock.now();

    // Two events are already in the log (created, running), so the beat is third.
    const frames = await collect(wiredRun, { heartbeatMs: 1000, pollMs: 250 }, 3);

    expect(frames.map((frame) => frame.kind)).toEqual(["event", "event", "heartbeat"]);
    const beat = frames[2];
    assert.ok(beat?.kind === "heartbeat");
    expect(beat.at).toBe(startedAt + 1000);
    expect(wiredRun.clock.waits.reduce((total, ms) => total + ms, 0)).toBe(1000);
  });

  it("beats on the default window when it is not told otherwise", async () => {
    const wiredRun = wired("running");

    const frames = await collect(wiredRun, {}, 3);

    const beat = frames[2];
    assert.ok(beat?.kind === "heartbeat");
    expect(wiredRun.clock.waits.reduce((total, ms) => total + ms, 0)).toBe(HEARTBEAT_MS);
  });

  it("stops the moment the client goes away", async () => {
    const wiredRun = wired("running");
    const controller = new AbortController();
    const stream = watchRun(
      RUN_ID,
      { runs: wiredRun.runs, clock: wiredRun.clock },
      { signal: controller.signal, heartbeatMs: 1000, pollMs: 250 },
    );

    const first = await stream.next();
    expect(first.done).toBe(false);

    // There is a second event waiting, but the client is gone: nothing is buffered
    // for a reader that will never come back.
    controller.abort();

    expect((await stream.next()).done).toBe(true);
  });

  it("says a cursor that is not a sequence number in the stream, and closes it", async () => {
    const wiredRun = wired("running");

    const frames = await collect(wiredRun, { lastEventId: -1 }, 1);

    expect(frames).toHaveLength(1);
    const failed = frames[0];
    assert.ok(failed?.kind === "error");
    expect(failed.error.code).toBe("E_INPUT_INVALID_VALUE");
  });

  it("reports an unknown run as a final error frame instead of streaming nothing forever", async () => {
    const wiredRun = wired("running");
    const stream = watchRun("run_nobody", { runs: wiredRun.runs, clock: wiredRun.clock }, {});

    const first = await stream.next();
    assert.ok(first.done !== true && first.value.kind === "error");
    expect(first.value.error.code).toBe("E_STORE_NOT_FOUND");
    expect((await stream.next()).done).toBe(true);
  });

  it("turns a log that stops being readable into an error frame, not silence", async () => {
    const wiredRun = wired("running");
    const honest = wiredRun.runs;
    let reads = 0;

    // Answers once, then the log is gone. A client left with a quiet socket could
    // not tell that from a run that simply has nothing more to say.
    const flaky: RunStore = {
      ...honest,
      listEvents: (runId) => {
        reads += 1;

        return reads === 1
          ? honest.listEvents(runId)
          : err(appError("E_STORE_BUSY", "the log is locked by another writer"));
      },
    };

    const frames: RunFrame[] = [];
    for await (const frame of watchRun(RUN_ID, { runs: flaky, clock: wiredRun.clock }, {})) {
      frames.push(frame);
    }

    expect(frames.map((frame) => frame.kind)).toEqual(["event", "event", "error"]);
    const failed = frames[2];
    assert.ok(failed?.kind === "error");
    expect(failed.error.code).toBe("E_STORE_BUSY");
  });
});
