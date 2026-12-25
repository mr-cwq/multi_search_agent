import type { RunEvent, RunStatus } from "@msa/core/browser";
import { describe, expect, it } from "vitest";

import { browserSource, follow, MAX_ERRORS } from "../src/live/follow";
import type { LiveSource, LiveView } from "../src/live/follow";
import { EMPTY } from "../src/live/reducer";

/**
 * What a follower does when the stream is neither quiet nor polite.
 *
 * The three failures a real page meets are all here: the terminal frame arrives and
 * the server hangs up (which the browser reads as a disconnect), the network drops
 * five times in a row, and a frame arrives that is not an event. Each one has exactly
 * one right answer, and none of them is "keep the session looking live".
 */

const RUN = "run_01";

function event(seq: number, payload: RunEvent["payload"]): RunEvent {
  return { eventId: `evt_${String(seq)}`, at: seq * 10, runId: RUN, seq, payload };
}

const beat = (seq: number): RunEvent => event(seq, { type: "run.heartbeat", at: seq });

const status = (seq: number, state: RunStatus): RunEvent => event(seq, { type: "run.status", status: state });

interface Harness {
  readonly source: LiveSource;
  readonly urls: string[];
  readonly views: LiveView[];
  readonly closes: number[];
  /** Push a frame, encoded the way the wire encodes one. */
  frame: (value: RunEvent | string) => void;
  error: () => void;
  listener: (type: "message" | "error") => ((event: unknown) => void) | undefined;
}

/** A source that is an object literal, which is the whole point of {@link LiveSource}. */
function harness(): Harness {
  const listeners = new Map<string, (event: unknown) => void>();
  const urls: string[] = [];
  const views: LiveView[] = [];
  const closes: number[] = [];

  const source: LiveSource = {
    addEventListener: (type, listener): void => {
      listeners.set(type, listener);
    },
    close: (): void => {
      closes.push(1);
    },
  };

  return {
    source,
    urls,
    views,
    closes,
    frame: (value): void => {
      const data = typeof value === "string" ? value : JSON.stringify(value);

      listeners.get("message")?.({ data });
    },
    error: (): void => {
      listeners.get("error")?.({});
    },
    listener: (type) => listeners.get(type),
  };
}

function follower(
  snapshot: { readonly events: readonly RunEvent[]; readonly lastSeq: number },
  onOpen?: (url: string) => LiveSource,
): { readonly run: ReturnType<typeof follow>; readonly bench: Harness } {
  const bench = harness();
  const run = follow({
    snapshot,
    url: (cursor) => `/runs/${RUN}/events?cursor=${String(cursor)}`,
    open: (url) => {
      bench.urls.push(url);

      return onOpen?.(url) ?? bench.source;
    },
    onChange: (view) => {
      bench.views.push(view);
    },
  });

  return { run, bench };
}

describe("a frame that ends the run", () => {
  it("closes the source at the terminal frame, and takes nothing after it", () => {
    const { bench, run } = follower({ events: [], lastSeq: 0 });

    bench.frame(beat(1));
    bench.frame(beat(2));
    bench.frame(status(3, "succeeded"));

    // The terminal frame is in the timeline before the source is closed, so a page
    // never has to decide whether it saw the end.
    expect(run.view().state.events.map((each) => each.seq)).toEqual([1, 2, 3]);
    expect(run.view().status.kind).toBe("closed");
    expect(bench.closes).toHaveLength(1);

    bench.frame(beat(4));

    expect(run.view().state.events.map((each) => each.seq)).toEqual([1, 2, 3]);
    expect(run.view().status.received).toBe(3);
  });

  it("never opens a stream for a run the snapshot already ended", () => {
    // The server answers `200 + immediate EOF` for a finished run, and `EventSource`
    // reads EOF as a disconnect: one page on an old run would retry forever.
    const { bench, run } = follower({ events: [status(1, "succeeded")], lastSeq: 1 });

    expect(bench.urls).toEqual([]);
    expect(bench.closes).toEqual([]);
    expect(run.view().status.kind).toBe("closed");
    expect(bench.views).toHaveLength(1);
  });
});

describe("a stream that gives up", () => {
  it("closes after five failures and says it gave up", () => {
    const { bench, run } = follower({ events: [], lastSeq: 0 });

    for (let attempt = 0; attempt < MAX_ERRORS; attempt += 1) {
      bench.error();
    }

    expect(run.view().status.kind).toBe("gaveUp");
    expect(run.view().status.errors).toBe(MAX_ERRORS);
    expect(bench.closes).toHaveLength(1);

    // A frame after giving up must not restart anything: the session is over, and
    // the banner's "click to reconnect" is the only way back.
    bench.frame(beat(1));

    expect(run.view().state.events).toEqual([]);
  });

  it("keeps counting failures up to the threshold without closing early", () => {
    const { bench, run } = follower({ events: [], lastSeq: 0 });

    bench.error();
    bench.error();

    expect(run.view().status.kind).toBe("open");
    expect(run.view().status.errors).toBe(2);
    expect(bench.closes).toEqual([]);
  });
});

describe("a frame that is not an event", () => {
  it("is counted as a bad frame, not as a disconnect", () => {
    const { bench, run } = follower({ events: [], lastSeq: 0 });

    bench.frame('{"type": "run.hea');
    bench.frame("[]");
    bench.frame(JSON.stringify({ ...beat(1), seq: 0 }));

    expect(run.view().status.badFrames).toBe(3);
    expect(run.view().status.kind).toBe("open");
    expect(bench.closes).toEqual([]);

    // The stream is still a stream: the next good frame is accepted, and the three
    // rejects are not three retries.
    bench.frame(beat(1));

    expect(run.view().state.events.map((each) => each.seq)).toEqual([1]);
    expect(run.view().status.badFrames).toBe(3);
  });
});

describe("the snapshot and the stream", () => {
  it("opens at the snapshot's cursor and does not repeat what it already has", () => {
    const { bench, run } = follower({ events: [beat(1), beat(2)], lastSeq: 2 });

    expect(bench.urls).toEqual([`/runs/${RUN}/events?cursor=2`]);

    // The server resumes from `Last-Event-ID`, so a frame at the cursor can arrive
    // when the client was one behind; it is the snapshot's, not news.
    bench.frame(beat(2));
    bench.frame(beat(3));

    expect(run.view().state.events.map((each) => each.seq)).toEqual([1, 2, 3]);
    expect(run.view().status.received).toBe(1);
  });

  it("publishes the snapshot before any frame arrives", () => {
    const { bench } = follower({ events: [beat(1)], lastSeq: 1 });

    expect(bench.views[0]?.state.events).toHaveLength(1);
    expect(bench.views[0]?.status).toEqual({ kind: "open", received: 0, badFrames: 0, errors: 0 });
  });
});

describe("stopping", () => {
  it("closes the source once, however many times it is asked, and then goes quiet", () => {
    const { bench, run } = follower({ events: [], lastSeq: 0 });

    const published = bench.views.length;

    run.stop();
    run.stop();

    expect(bench.closes).toHaveLength(1);

    // A frame delivered between the stop and the browser noticing it must not reach
    // the page: the effect that stopped the follower has already unmounted the view.
    bench.frame(beat(1));

    expect(bench.views).toHaveLength(published);
  });
});

describe("the browser adapter", () => {
  it("is a live source for both words the follower says", () => {
    // Compile-time proof that `EventSource` narrows to `LiveSource` with no cast, and
    // no runtime construction: happy-dom has no server to open a stream against.
    const open: (url: string) => LiveSource = browserSource;

    expect(typeof open).toBe("function");
  });
});

describe("the reducer's starting point", () => {
  it("is what an empty snapshot produces", () => {
    const { run } = follower({ events: [], lastSeq: 0 });

    expect(run.view().state).toEqual(EMPTY);
  });
});
