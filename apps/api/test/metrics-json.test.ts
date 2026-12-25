import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  APP_VERSION,
  METRIC_NAMES,
  METRICS_JSON_PATH,
  MetricsReportSchema,
  createMemoryRunStore,
  createMemoryStepOutputStore,
} from "@msa/core";
import type { RunStore } from "@msa/core";

import { buildServer } from "../src/server.js";
import { parsePrometheusText } from "../../../test/support/prometheus-text.js";

/**
 * The two read faces of one fold (ADR-0028).
 *
 * Every assertion here is a comparison against the text `/metrics` writes rather than
 * a list typed into this file: a family added to the inventory, or a filter added to one
 * side, has to move both or fail here. That is the only way "they agree" stays true
 * after the next ticket.
 */

/** One run that started and failed: enough log for both faces to say something. */
function storeWithOneFailedRun(): RunStore {
  const runs = createMemoryRunStore();
  assert.ok(
    runs.createRun({
      id: "run_api",
      question: "Does /ui/metrics read the same log?",
      status: "queued",
      createdAt: 1_766_400_000_000,
      constraints: { maxRounds: 1, budgetUsd: 0.1 },
    }).ok,
  );
  assert.ok(runs.appendEvent("run_api", { eventId: "e2", at: 1, payload: { type: "run.status", status: "running" } }).ok);
  assert.ok(runs.appendEvent("run_api", { eventId: "e3", at: 2, payload: { type: "run.status", status: "failed" } }).ok);

  return runs;
}

async function readBoth(store: RunStore): Promise<{ text: string; json: unknown }> {
  const server = buildServer({ store, outputs: createMemoryStepOutputStore() });
  try {
    const text = await server.inject({ method: "GET", url: "/metrics" });
    const json = await server.inject({ method: "GET", url: METRICS_JSON_PATH });

    return { text: text.body, json: json.json() };
  } finally {
    await server.close();
  }
}

describe(`GET ${METRICS_JSON_PATH}`, () => {
  it("answers the four blocks of ADR-0028, with the build it is running", async () => {
    const { json } = await readBoth(storeWithOneFailedRun());
    const report = MetricsReportSchema.parse(json);

    expect(Object.keys(report).sort()).toEqual(["build", "counters", "families", "histograms"]);
    expect(report.build).toEqual({ version: APP_VERSION, node: process.version });
    assert.ok(report.families.length > 0, "a run that failed has a family to report");
  });

  it("names exactly the families the text declares, and gives each the same type", async () => {
    // The assertion the ADR asks for: one set of names, and a type that is the `# TYPE`
    // line in the other notation. Drift has two shapes only — a second fold, or a filter
    // on one side — and this catches both.
    const { text, json } = await readBoth(storeWithOneFailedRun());
    const report = MetricsReportSchema.parse(json);
    const fromText = parsePrometheusText(text).map((family) => ({ name: family.name, type: family.type }));

    expect(report.families.map((family) => ({ name: family.name, type: family.type }))).toEqual(fromText);
  });

  it("carries the same counter samples the text does, for the families it carries", async () => {
    const { text, json } = await readBoth(storeWithOneFailedRun());
    const report = MetricsReportSchema.parse(json);
    const fromText = parsePrometheusText(text);
    const runs = fromText.find((family) => family.name === METRIC_NAMES.runTotal);

    expect(runs?.samples.map((sample) => [sample.labels["status"], sample.value])).toEqual([["failed", 1]]);
    expect(
      report.counters
        .filter((sample) => sample.family === METRIC_NAMES.runTotal)
        .map((sample) => [sample.labels["status"], sample.value]),
    ).toEqual([["failed", 1]]);
  });

  it("says the same thing on an empty store, and still carries the build info family", async () => {
    // `msa_build_info` is registered by the process, not derived from a log, so the
    // families on an empty database are exactly the process's own: the JSON and the text
    // must agree there too, which is where a "no samples, no families" shortcut would
    // show up.
    const { text, json } = await readBoth(createMemoryRunStore());

    expect(parsePrometheusText(text).map((family) => family.name)).toEqual([METRIC_NAMES.buildInfo]);
    expect(MetricsReportSchema.parse(json).families.map((family) => family.name)).toEqual([
      METRIC_NAMES.buildInfo,
    ]);
  });

  it("is never cached, because a reading is about a moment that has passed", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    try {
      const response = await server.inject({ method: "GET", url: METRICS_JSON_PATH });

      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-type"]).toMatch(/^application\/json/);
    } finally {
      await server.close();
    }
  });

  it("answers GET and nothing else", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    try {
      const posted = await server.inject({ method: "POST", url: METRICS_JSON_PATH, payload: {} });

      expect(posted.statusCode).not.toBe(200);
    } finally {
      await server.close();
    }
  });

  it("answers the web face's own route, not the shell, when a build is present", async () => {
    // The wildcard that serves the shell for every `/ui/*` path is registered after this
    // route, and only exists when a build does. The static path has to win, or a page
    // would receive HTML where it asked for JSON.
    const root = await mkdtemp(join(tmpdir(), "msa-ui-metrics-"));
    await mkdir(join(root, "assets"), { recursive: true });
    await writeFile(join(root, "index.html"), "<!doctype html><html><body></body></html>", "utf8");

    const server = buildServer({
      store: createMemoryRunStore(),
      outputs: createMemoryStepOutputStore(),
      uiRoot: root,
    });
    try {
      const response = await server.inject({ method: "GET", url: METRICS_JSON_PATH });
      const shell = await server.inject({ method: "GET", url: "/ui/runs/run_abc" });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toMatch(/^application\/json/);
      expect(shell.headers["content-type"]).toMatch(/^text\/html/);
    } finally {
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
