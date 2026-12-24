import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { APP_VERSION, MetricsRegistry, createMemoryRunStore, createMemoryStepOutputStore, registerBuildInfo } from "@msa/core";

import { buildServer } from "../src/server.js";
import { parsePrometheusText, sampleNames } from "../../../test/support/prometheus-text.js";

describe("GET /metrics", () => {
  it("answers 200 as Prometheus text that the format parser accepts", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    try {
      const response = await server.inject({ method: "GET", url: "/metrics" });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toMatch(/^text\/plain/);

      const families = parsePrometheusText(response.body);
      const buildInfo = families.find((family) => family.name === "msa_build_info");

      assert.ok(buildInfo !== undefined, "every scrape carries msa_build_info");
      assert.equal(buildInfo.type, "gauge");
      assert.equal(buildInfo.samples[0]?.labels["version"], APP_VERSION);
      assert.equal(buildInfo.samples[0]?.value, 1);
    } finally {
      await server.close();
    }
  });

  it("serves the live registry, so a family added later needs no route change", async () => {
    const metrics = new MetricsRegistry();
    metrics.counter("msa_source_hit_total", "Search hits per source.", ["source"]).inc({ source: "tavily" }, 3);

    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore(), metrics });
    try {
      const response = await server.inject({ method: "GET", url: "/metrics" });
      const families = parsePrometheusText(response.body);

      assert.deepEqual(sampleNames(families), ["msa_build_info", "msa_source_hit_total"]);
      const hits = families.find((family) => family.name === "msa_source_hit_total");
      assert.deepEqual(hits?.samples, [
        { name: "msa_source_hit_total", labels: { source: "tavily" }, value: 3 },
      ]);
    } finally {
      await server.close();
    }
  });

  it("fails the start instead of silently replacing an already registered family", () => {
    const metrics = new MetricsRegistry();
    registerBuildInfo(metrics, { version: "0.0.9", node: "v0.0.0" });

    expect(() => buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore(), metrics })).toThrow(/msa_build_info/);
  });

  it("names no family that nobody registered", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    try {
      const response = await server.inject({ method: "GET", url: "/metrics" });
      const families = parsePrometheusText(response.body);

      for (const family of families) {
        expect(family.name, family.name).toMatch(/^msa_[a-zA-Z0-9_:]*$/);
      }
      expect(sampleNames(families)).toEqual(["msa_build_info"]);
    } finally {
      await server.close();
    }
  });
});
