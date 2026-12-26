import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createMemoryRunStore, createMemoryStepOutputStore } from "@msa/core";
import type { Clock, Run, RunEventDraft, RunStatus, RunStore } from "@msa/core";

import { buildServer } from "../src/server.js";

/**
 * `GET /runs/:id/events` end to end, over `inject`.
 *
 * The clock is scripted: "the CLI wrote another event" is what the stream's own
 * wait does, so a fifteen-second cadence and a run finishing mid-stream both cost
 * one loop iteration instead of one real second.
 */

const RUN_ID = "run_watch";
const AT = 1766400000000;

const RUN: Run = {
  id: RUN_ID,
  question: "how does fts5 rank",
  status: "queued",
  createdAt: AT,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

function statusDraft(eventId: string, status: RunStatus): RunEventDraft {
  return { eventId, at: AT, payload: { type: "run.status", status } };
}

interface Harness {
  readonly store: RunStore;
  readonly clock: Clock;
}

/**
 * A run whose log grows while the stream is waiting. `duringSleep` is called with
 * the ordinal of each wait, which is also how the test says "by the third look,
 * the CLI had finished".
 */
function harness(duringSleep: (ordinal: number) => void = () => undefined): Harness {
  const store = createMemoryRunStore();
  assert.ok(store.createRun(RUN).ok);

  let now = AT;
  let waits = 0;

  return {
    store,
    clock: {
      now: () => now,
      sleep: (ms) => {
        waits += 1;
        duringSleep(waits);
        now += ms;

        return Promise.resolve(true);
      },
    },
  };
}

interface Frame {
  readonly id: string | undefined;
  /** `event:` is expected to be absent on every frame — see `sseBytes`. */
  readonly event: string | undefined;
  readonly data: string | undefined;
  readonly comment: string | undefined;
}

/**
 * The event's own type, read from the envelope — where it lives on the wire now that
 * frames are unnamed. A frame that does not parse fails the case rather than being
 * skipped: every non-comment frame here is expected to be one event.
 */
function typeOf(frame: Frame): string {
  return (JSON.parse(frame.data ?? "null") as { payload: { type: string } }).payload.type;
}

function parseFrames(body: string): Frame[] {
  return body
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = block.split("\n");

      return {
        id: lines.find((line) => line.startsWith("id: "))?.slice(4),
        event: lines.find((line) => line.startsWith("event: "))?.slice(7),
        data: lines.find((line) => line.startsWith("data: "))?.slice(6),
        comment: lines.find((line) => line.startsWith(": "))?.slice(2),
      };
    });
}

async function stream(
  wired: Harness,
  url = `/runs/${RUN_ID}/events`,
  headers: Record<string, string> = {},
  watch: { heartbeatMs?: number; pollMs?: number } = { heartbeatMs: 1000, pollMs: 250 },
): Promise<{ status: number; body: string; contentType: string | undefined }> {
  const server = buildServer({ store: wired.store, outputs: createMemoryStepOutputStore(), clock: wired.clock, watch });

  try {
    const response = await server.inject({ method: "GET", url, headers });

    return {
      status: response.statusCode,
      body: response.body,
      contentType: response.headers["content-type"],
    };
  } finally {
    await server.close();
  }
}

describe("GET /runs/:id/events", () => {
  it("streams the log as events and closes after the frame that ends the run", async () => {
    const wired = harness();
    assert.ok(wired.store.appendEvent(RUN_ID, statusDraft("ev_1", "running")).ok);
    assert.ok(wired.store.appendEvent(RUN_ID, statusDraft("ev_2", "succeeded")).ok);

    const response = await stream(wired);

    expect(response.status).toBe(200);
    expect(response.contentType).toContain("text/event-stream");

    const frames = parseFrames(response.body);
    expect(frames.map((frame) => frame.id)).toEqual(["1", "2", "3"]);
    // Unnamed frames: the page listens for `message`, and a named frame would never
    // reach it. The type travels in the envelope instead, one copy of one fact.
    expect(frames.map((frame) => frame.event)).toEqual([undefined, undefined, undefined]);
    expect(frames.map(typeOf)).toEqual(["run.created", "run.status", "run.status"]);
    // `data:` carries the whole event, not just the payload: the page's timeline
    // prints `at`, and it can only print a time it was actually sent.
    expect(JSON.parse(frames[2]?.data ?? "null")).toMatchObject({
      seq: 3,
      runId: RUN_ID,
      payload: { type: "run.status", status: "succeeded" },
    });
    // The last frame is the outcome, and only then is the stream over: a client
    // never has to guess a run's fate from silence.
    expect(response.body.endsWith("\n\n")).toBe(true);
  });

  it("resumes from Last-Event-ID with no repeat and no gap", async () => {
    const wired = harness();
    assert.ok(wired.store.appendEvent(RUN_ID, statusDraft("ev_1", "running")).ok);
    assert.ok(wired.store.appendEvent(RUN_ID, statusDraft("ev_2", "succeeded")).ok);

    const response = await stream(wired, `/runs/${RUN_ID}/events`, { "last-event-id": "2" });

    expect(parseFrames(response.body).map((frame) => frame.id)).toEqual(["3"]);
  });

  it("follows a run that is still going, and stops when it ends", async () => {
    const wired = harness((ordinal) => {
      if (ordinal === 1) {
        assert.ok(wired.store.appendEvent(RUN_ID, statusDraft("ev_1", "running")).ok);
      }

      if (ordinal === 2) {
        assert.ok(wired.store.appendEvent(RUN_ID, statusDraft("ev_2", "succeeded")).ok);
      }
    });

    const frames = parseFrames((await stream(wired)).body);

    expect(frames.map((frame) => frame.id)).toEqual(["1", "2", "3"]);
    // Unnamed frames: the page listens for `message`, and a named frame would never
    // reach it. The type travels in the envelope instead, one copy of one fact.
    expect(frames.map((frame) => frame.event)).toEqual([undefined, undefined, undefined]);
    expect(frames.map(typeOf)).toEqual(["run.created", "run.status", "run.status"]);
  });

  it("keeps a comment line every heartbeat window while it waits", async () => {
    const wired = harness((ordinal) => {
      // A run has to go through `running`: the state machine does not let a queued
      // run jump straight to a terminal status.
      if (ordinal === 5) {
        assert.ok(wired.store.appendEvent(RUN_ID, statusDraft("ev_running", "running")).ok);
      }

      if (ordinal === 6) {
        assert.ok(wired.store.appendEvent(RUN_ID, statusDraft("ev_done", "succeeded")).ok);
      }
    });

    const raw = await stream(wired);
    const frames = parseFrames(raw.body);

    // Four polls of 250 ms make one 1000 ms window, so the beat lands between the
    // creation frame and the outcome.
    expect(frames.map((frame) => frame.comment ?? typeOf(frame))).toEqual([
      "run.created",
      "heartbeat",
      "run.status",
      "run.status",
    ]);
    expect(frames[1]?.data).toBeUndefined();
  });

  it("refuses a cursor that is not a sequence number", async () => {
    const response = await stream(harness(), `/runs/${RUN_ID}/events`, { "last-event-id": "abc" });

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({ code: "E_INPUT_INVALID" });
  });

  it("answers an unknown run with 404 before a single header goes out", async () => {
    const wired = harness();

    const response = await stream(wired, "/runs/run_nobody/events");

    expect(response.status).toBe(404);
    expect(JSON.parse(response.body)).toMatchObject({ code: "E_STORE_NOT_FOUND" });
  });
});
