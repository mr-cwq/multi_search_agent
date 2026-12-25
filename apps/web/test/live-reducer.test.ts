import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { RUN_STATUSES, isTerminalStatus } from "@msa/core/browser";
import type { RunEvent, RunStatus } from "@msa/core/browser";
import { describe, expect, it } from "vitest";

import { EMPTY, fromSnapshot, isTerminalEvent, reduce } from "../src/live/reducer";

/**
 * The reducer's five arguments with whoever reads the log next.
 *
 * Every case here is one a real client hits: a stream read from a stale
 * `Last-Event-ID` replays frames the snapshot had; a reconnect after a dropped
 * connection can deliver them out of order; a stream that ends without a terminal
 * event leaves the run open as far as the page knows. None of them is exotic, so
 * none of them gets to be a browser session.
 */

const RUN = "run_01";

function event(seq: number, payload: RunEvent["payload"]): RunEvent {
  return { eventId: `evt_${String(seq)}`, at: seq * 10, runId: RUN, seq, payload };
}

const beat = (seq: number): RunEvent => event(seq, { type: "run.heartbeat", at: seq });

const status = (seq: number, state: RunStatus): RunEvent => event(seq, { type: "run.status", status: state });

const DONE = (seq: number): RunEvent => status(seq, "succeeded");

describe("the reducer", () => {
  it("keeps the order the log has, and refuses a frame older than the cursor", () => {
    // 3 arrives first (the stream started mid-log), then two stragglers from before it.
    const state = [beat(3), beat(1), beat(2)].reduce(reduce, EMPTY);

    expect(state.events.map((each) => each.seq)).toEqual([3]);
    expect(state.lastSeen).toBe(3);
    expect(state.closed).toBe(false);
  });

  it("appends a duplicate frame once", () => {
    const state = [beat(1), beat(1), beat(2), beat(2), beat(2)].reduce(reduce, EMPTY);

    expect(state.events.map((each) => each.seq)).toEqual([1, 2]);
    expect(state.lastSeen).toBe(2);
  });

  it("stops at a terminal event and refuses everything after it", () => {
    const state = [beat(1), DONE(2), beat(3), status(4, "failed")].reduce(reduce, EMPTY);

    expect(state.events.map((each) => each.seq)).toEqual([1, 2]);
    expect(state.lastSeen).toBe(2);
    expect(state.closed).toBe(true);
  });

  it("lets a snapshot and a stream overlap without repeating a seq", () => {
    // The snapshot has 1..3 and the store says 3 is last; the stream resumes at 3
    // because the client's cursor was one behind.
    const snapshot = fromSnapshot({ events: [beat(1), beat(2), beat(3)], lastSeq: 3 });

    expect(snapshot.events).toHaveLength(3);
    expect(snapshot.lastSeen).toBe(3);

    const after = [beat(3), beat(4)].reduce(reduce, snapshot);

    expect(after.events.map((each) => each.seq)).toEqual([1, 2, 3, 4]);
    expect(after.lastSeen).toBe(4);
  });

  it("stays open when a stream ends without a terminal event", () => {
    // The stream closed; the log did not finish. `closed` belongs to the event, not
    // to the connection, so a run that is still going stays open after EOF.
    const state = [beat(1), beat(2), status(3, "running"), event(4, stepPayload(4))].reduce(reduce, EMPTY);

    expect(state.events).toHaveLength(4);
    expect(state.closed).toBe(false);
  });
});

describe("the reducer's other two promises", () => {
  it("never writes through its argument", () => {
    const before = fromSnapshot({ events: [beat(1)], lastSeq: 1 });
    const copy = JSON.stringify(before);

    const after = reduce(before, beat(2));

    expect(JSON.stringify(before)).toBe(copy);
    expect(after.events).not.toBe(before.events);
    expect(after).not.toBe(before);
  });

  it("hands back the same state when it refuses a frame", () => {
    // Identity, not a copy: an unchanged object is how the view knows there is
    // nothing to repaint, and a duplicate frame is not a reason to repaint a timeline.
    const state = fromSnapshot({ events: [beat(1), beat(2)], lastSeq: 2 });

    expect(reduce(state, beat(2))).toBe(state);
  });

  it("agrees with core's terminal table on every status", () => {
    // The page's terminal predicate and `isTerminalStatus` must not drift: the day a
    // status is added, this fails rather than the page drawing a finished run as live.
    const disagreements = RUN_STATUSES.filter((state) => {
      return isTerminalEvent(status(1, state)) !== isTerminalStatus(state);
    });

    expect(disagreements).toEqual([]);
  });

  it("is not where React or a stream has been smuggled in", () => {
    // A reducer that imported React could not be tested without a component, and one
    // that imported `EventSource` could not be tested without a browser.
    const path = [join("apps", "web", "src", "live", "reducer.ts"), join("src", "live", "reducer.ts")]
      .map((candidate) => resolve(process.cwd(), candidate))
      .find((candidate) => existsSync(candidate));

    if (path === undefined) {
      throw new Error("the suite could not find src/live/reducer.ts from its working directory");
    }

    const source = readFileSync(path, "utf8");

    // The patterns name code, not prose: the file's own comments mention all three
    // words, and a test that matched them would fail on the explanation.
    expect(source).not.toMatch(/from ["']react["']|new EventSource|setTimeout\(|setInterval\(/u);
  });
});

/** A step payload, for the one case that needs an event that is neither heartbeat nor status. */
function stepPayload(seq: number): RunEvent["payload"] {
  return {
    type: "step.created",
    step: {
      id: `step_${String(seq)}`,
      runId: RUN,
      kind: "plan",
      inputHash: `hash_${String(seq)}`,
      status: "running",
      attempts: 1,
      createdAt: seq * 10,
    },
  };
}
