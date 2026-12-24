import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import {
  APP_VERSION,
  METRIC_NAMES,
  createMemoryRunStore,
  createMemoryStepOutputStore,
} from "@msa/core";
import type { RunStore } from "@msa/core";

import { buildServer } from "../src/server.js";
import { parsePrometheusText, sampleNames } from "../../../test/support/prometheus-text.js";

/** One run, created and failed: enough log for the scrape to have something to say. */
function storeWithOneFailedRun(): RunStore {
  const runs = createMemoryRunStore();
  assert.ok(
    runs.createRun({
      id: "run_api",
      question: "Does /metrics read the log?",
      status: "queued",
      createdAt: 1_766_400_000_000,
      constraints: { maxRounds: 1, budgetUsd: 0.1 },
    }).ok,
  );
  assert.ok(runs.appendEvent("run_api", { eventId: "e2", at: 1, payload: { type: "run.status", status: "running" } }).ok);
  assert.ok(runs.appendEvent("run_api", { eventId: "e3", at: 2, payload: { type: "run.status", status: "failed" } }).ok);

  return runs;
}

describe("GET /metrics", () => {
  it("answers 200 as Prometheus text that the format parser accepts", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    try {
      const response = await server.inject({ method: "GET", url: "/metrics" });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toMatch(/^text\/plain/);

      const families = parsePrometheusText(response.body);
      const buildInfo = families.find((family) => family.name === METRIC_NAMES.buildInfo);

      assert.ok(buildInfo !== undefined, "every scrape carries msa_build_info");
      assert.equal(buildInfo.type, "gauge");
      assert.equal(buildInfo.samples[0]?.labels["version"], APP_VERSION);
      assert.equal(buildInfo.samples[0]?.value, 1);
    } finally {
      await server.close();
    }
  });

  it("derives the families from the run log, so a scrape says what the store says", async () => {
    const server = buildServer({ store: storeWithOneFailedRun(), outputs: createMemoryStepOutputStore() });
    try {
      const response = await server.inject({ method: "GET", url: "/metrics" });
      const families = parsePrometheusText(response.body);

      const runs = families.find((family) => family.name === METRIC_NAMES.runTotal);
      assert.deepEqual(runs?.samples, [
        {
          name: METRIC_NAMES.runTotal,
          labels: { status: "failed" },
          value: 1,
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it("answers the same body twice, because it is a fold and not a counter in this process", async () => {
    const server = buildServer({ store: storeWithOneFailedRun(), outputs: createMemoryStepOutputStore() });
    try {
      const first = await server.inject({ method: "GET", url: "/metrics" });
      const second = await server.inject({ method: "GET", url: "/metrics" });

      // A process-wide registry would have answered 2 on the second scrape, which
      // would be a number about this server rather than about the runs it serves.
      expect(second.body).toBe(first.body);
    } finally {
      await server.close();
    }
  });

  it("names no family that nobody registered", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    try {
      const response = await server.inject({ method: "GET", url: "/metrics" });
      const families = parsePrometheusText(response.body);

      for (const family of families) {
        expect(family.name, family.name).toMatch(/^msa_[a-zA-Z0-9_:]*$/);
      }
      expect(sampleNames(families)).toEqual([METRIC_NAMES.buildInfo]);
    } finally {
      await server.close();
    }
  });
});
