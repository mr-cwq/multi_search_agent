import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createMemoryRunStore, createMemoryStepOutputStore } from "@msa/core";
import type { Run, RunEventDraft, RunStatus, RunStore } from "@msa/core";

import { buildServer } from "../src/server.js";

/**
 * The read routes, and the absence of the write ones.
 *
 * The store is the real memory adapter: these tests are about what HTTP does
 * with a log, not about whether a log can be stored.
 */

const AT = 1766400000000;

function runFixture(id: string, createdAt: number): Run {
  return {
    id,
    question: `what about ${id}`,
    status: "queued",
    createdAt,
    constraints: { maxRounds: 2, budgetUsd: 0.3 },
  };
}

function statusDraft(eventId: string, status: RunStatus): RunEventDraft {
  return { eventId, at: AT, payload: { type: "run.status", status } };
}

function storeWithRuns(): RunStore {
  const store = createMemoryRunStore();

  for (const [id, createdAt] of [
    ["run_old", AT],
    ["run_new", AT + 2000],
    ["run_mid", AT + 1000],
  ] as const) {
    assert.ok(store.createRun(runFixture(id, createdAt)).ok);
  }

  assert.ok(store.appendEvent("run_mid", statusDraft("ev_running", "running")).ok);

  return store;
}

async function withServer(store: RunStore, body: (server: ReturnType<typeof buildServer>) => Promise<void>): Promise<void> {
  const server = buildServer({ store, outputs: createMemoryStepOutputStore() });

  try {
    await body(server);
  } finally {
    await server.close();
  }
}

describe("GET /runs", () => {
  it("lists the recent runs newest first", async () => {
    await withServer(storeWithRuns(), async (server) => {
      const response = await server.inject({ method: "GET", url: "/runs" });

      expect(response.statusCode).toBe(200);
      expect(response.json<{ runs: { run: Run }[] }>().runs.map((entry) => entry.run.id)).toEqual([
        "run_new",
        "run_mid",
        "run_old",
      ]);
    });
  });

  it("takes a limit, and hands back the steps it already knows about", async () => {
    await withServer(storeWithRuns(), async (server) => {
      const response = await server.inject({ method: "GET", url: "/runs?limit=1" });
      const body = response.json<{ runs: { run: Run; lastSeq: number }[] }>();

      expect(response.statusCode).toBe(200);
      expect(body.runs).toHaveLength(1);
      expect(body.runs[0]?.run.id).toBe("run_new");

      const mid = await server.inject({ method: "GET", url: "/runs?limit=2" });
      expect(mid.json<{ runs: { run: Run; lastSeq: number }[] }>().runs[1]).toMatchObject({
        lastSeq: 2,
      });
    });
  });

  it("refuses a limit that is not a count", async () => {
    await withServer(storeWithRuns(), async (server) => {
      for (const url of ["/runs?limit=0", "/runs?limit=-3", "/runs?limit=abc", "/runs?limit=101", "/runs?limit=1.5"]) {
        const response = await server.inject({ method: "GET", url });

        expect(response.statusCode, url).toBe(400);
        expect(response.json<{ code: string }>().code, url).toBe("E_INPUT_INVALID");
      }
    });
  });
});

describe("GET /runs/:id", () => {
  it("answers with the run, its steps and its whole log", async () => {
    await withServer(storeWithRuns(), async (server) => {
      const response = await server.inject({ method: "GET", url: "/runs/run_mid" });

      expect(response.statusCode).toBe(200);
      const body = response.json<{ run: Run; steps: unknown[]; lastSeq: number; events: { seq: number; payload: { type: string } }[] }>();
      expect(body.run.status).toBe("running");
      expect(body.steps).toEqual([]);
      expect(body.lastSeq).toBe(2);
      expect(body.events.map((event) => event.payload.type)).toEqual(["run.created", "run.status"]);
    });
  });

  it("answers an unknown run with 404 and the store's own code", async () => {
    await withServer(storeWithRuns(), async (server) => {
      const response = await server.inject({ method: "GET", url: "/runs/run_nobody" });

      expect(response.statusCode).toBe(404);
      expect(response.json<{ code: string }>().code).toBe("E_STORE_NOT_FOUND");
    });
  });
});

describe("the routes that are not there", () => {
  it("has no way to create, cancel or resume a run over HTTP", async () => {
    const store = storeWithRuns();

    await withServer(store, async (server) => {
      const attempts = [
        { method: "POST" as const, url: "/runs", payload: { question: "a new run" } },
        { method: "POST" as const, url: "/runs/run_mid/resume" },
        { method: "POST" as const, url: "/runs/run_mid/cancel" },
        { method: "DELETE" as const, url: "/runs/run_mid" },
        { method: "PUT" as const, url: "/runs/run_mid" },
      ];

      for (const attempt of attempts) {
        const response = await server.inject(attempt);

        // 404, not "accepted and ignored": the API may not even pretend to write.
        expect(response.statusCode, `${attempt.method} ${attempt.url}`).toBe(404);
      }

      // And nothing changed behind the refusals.
      const after = await server.inject({ method: "GET", url: "/runs" });
      expect(after.json<{ runs: unknown[] }>().runs).toHaveLength(3);
      expect((await server.inject({ method: "GET", url: "/runs/run_mid" })).json<{ run: Run }>().run.status).toBe(
        "running",
      );
    });
  });
});
