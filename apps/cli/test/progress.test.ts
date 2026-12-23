import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createMemoryRunStore, ok } from "@msa/core";
import type { RunEvent, RunStore } from "@msa/core";

import { lineFor, watchRunEvents } from "../src/progress.js";

/**
 * The two renders of a live run: a sentence for a person, a JSON object for a
 * program, and neither of them inventing an event the log does not have.
 */

function eventOf(seq: number): RunEvent {
  return {
    eventId: `run_1:${String(seq)}`,
    runId: "run_1",
    seq,
    at: 1_700_000_000_000,
    payload: { type: "run.status", status: "running" },
  };
}

function storeWith(events: readonly RunEvent[]): RunStore {
  // The memory store's other methods are never called here; only `listEvents` is,
  // and it answers with the list the test is growing.
  return { ...createMemoryRunStore(), listEvents: () => ok(events) };
}

describe("lineFor", () => {
  it("says a sentence on a terminal and one JSON object in a pipe", () => {
    const event = eventOf(3);

    const tty = lineFor(true, event);
    const json = lineFor(false, event);

    expect(tty).not.toContain("{");
    assert.ok(!json.includes("\n"), "a JSON line is one line");
    expect(JSON.parse(json)).toMatchObject({ seq: 3, payload: { type: "run.status" } });
  });
});

describe("watchRunEvents", () => {
  it("prints what is already in the log, and then only what is new", () => {
    const written: string[] = [];
    const events: RunEvent[] = [eventOf(1), eventOf(2)];
    const store = storeWith(events);

    const watcher = watchRunEvents(store, "run_1", {
      tty: true,
      write: (chunk) => written.push(chunk),
    });

    expect(written).toHaveLength(2);

    events.push(eventOf(3));
    watcher.drain();
    watcher.drain();

    expect(written).toHaveLength(3);
    watcher.stop();
  });

  it("stops on request, so a watcher cannot keep a finished process alive", () => {
    const events: RunEvent[] = [];
    const written: string[] = [];
    const watcher = watchRunEvents(storeWith(events), "run_1", {
      tty: false,
      intervalMs: 1_000,
      write: (chunk) => written.push(chunk),
    });

    watcher.stop();
    events.push(eventOf(1));
    watcher.drain();

    // The drain after stop still reads once — the caller asked for the tail — but
    // the timer is gone, which is what `stop` promises.
    expect(written).toHaveLength(1);
  });

  it("prints a run's real events from a real store, one per line", () => {
    const store = createMemoryRunStore();
    const created = store.createRun({
      id: "run_1",
      question: "why",
      status: "queued",
      createdAt: 0,
      constraints: { maxRounds: 1, budgetUsd: 0.3 },
    });
    assert.ok(created.ok);

    const written: string[] = [];
    const watcher = watchRunEvents(store, "run_1", {
      tty: false,
      write: (chunk) => written.push(chunk),
    });
    watcher.stop();

    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0] ?? "{}")).toMatchObject({ payload: { type: "run.created" } });
  });
});
