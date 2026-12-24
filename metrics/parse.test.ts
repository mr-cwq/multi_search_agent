import { describe, expect, it } from "vitest";

import { createMemoryRunStore, createMemoryStepOutputStore } from "@msa/core";

import { buildServer } from "../apps/api/src/server.js";
import { parsePrometheusText, sampleNames } from "../test/support/prometheus-text.js";

/**
 * The metrics step of `gate:s4`, on its first day.
 *
 * S4-01 does not add a family; it makes the gate exist and puts one true
 * assertion under it. Everything here is already true: the API answers `/metrics`
 * as Prometheus text, and the reader in `test/support/prometheus-text.ts` — written
 * from the 0.0.4 spec, not from our renderer — accepts it. Later tickets in S4
 * tighten this file: the histogram shape, the derived families, the snapshot sums.
 */
describe("the metrics read surface", () => {
  it("answers Prometheus text the spec's own grammar accepts", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });

    try {
      const response = await server.inject({ method: "GET", url: "/metrics" });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toMatch(/^text\/plain/);

      const families = parsePrometheusText(response.body);

      // Parsing succeeding is the assertion: a family the grammar refuses fails here.
      expect(sampleNames(families)).toContain("msa_build_info");
    } finally {
      await server.close();
    }
  });

  it("carries the build identity, so a scrape can say which binary answered", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });

    try {
      const response = await server.inject({ method: "GET", url: "/metrics" });
      const family = parsePrometheusText(response.body).find((entry) => entry.name === "msa_build_info");

      expect(family?.type).toBe("gauge");
      expect(family?.samples[0]?.labels["node"]).toBe(process.version);
    } finally {
      await server.close();
    }
  });
});
