import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { MetricsRegistry, PROMETHEUS_CONTENT_TYPE, registerBuildInfo } from "../src/index.js";
import type { ParsedSample } from "../../../test/support/prometheus-text.js";
import { parsePrometheusText, sampleNames } from "../../../test/support/prometheus-text.js";

function sampleFor(samples: readonly ParsedSample[], labelName: string, labelValue: string): ParsedSample {
  const found = samples.find((sample) => sample.labels[labelName] === labelValue);
  assert.ok(found !== undefined, `no sample with ${labelName}="${labelValue}"`);

  return found;
}

describe("metrics registry", () => {
  it("renders a counter family as Prometheus text, sorted by label", () => {
    const registry = new MetricsRegistry();
    const hits = registry.counter("msa_source_hit_total", "Search hits per source.", ["source"]);
    hits.inc({ source: "tavily" });
    hits.inc({ source: "tavily" });
    hits.inc({ source: "bing" });

    const families = parsePrometheusText(registry.render());
    assert.equal(families.length, 1, "one family");
    const [family] = families;
    assert.equal(family?.name, "msa_source_hit_total");
    assert.equal(family?.type, "counter");
    assert.equal(family?.help, "Search hits per source.");
    assert.deepEqual(
      family?.samples.map((sample) => [sample.labels["source"], sample.value]),
      [
        ["bing", 1],
        ["tavily", 2],
      ],
      "samples come out in a stable order, so a diff in the output means a real change",
    );
  });

  it("renders a gauge's last value, not its history", () => {
    const registry = new MetricsRegistry();
    const depth = registry.gauge("msa_queue_depth", "Runs waiting for a worker.");

    depth.set(3);
    depth.set(5);

    const [family] = parsePrometheusText(registry.render());
    assert.equal(family?.type, "gauge");
    assert.deepEqual(family?.samples, [{ name: "msa_queue_depth", labels: {}, value: 5 }]);
  });

  it("refuses to overwrite a registered metric instead of silently replacing it", () => {
    const registry = new MetricsRegistry();
    registry.gauge("msa_build_info", "The first description.").set(1);

    expect(() => registry.gauge("msa_build_info", "The second description.")).toThrow(/msa_build_info/);
    expect(() => registry.counter("msa_build_info", "Wrong kind.")).toThrow(/msa_build_info/);

    const [family] = parsePrometheusText(registry.render());
    assert.equal(family?.help, "The first description.", "the original registration survives");
    assert.equal(familiesCount(registry.render()), 1, "still exactly one family");
  });

  it("refuses a name outside the project namespace or the exposition charset", () => {
    const registry = new MetricsRegistry();

    expect(() => registry.counter("requests_total", "Someone else's name.")).toThrow(/msa_/);
    expect(() => registry.counter("msa_bad name", "A space is not allowed.")).toThrow(/not a valid/);
  });

  it("refuses labels the family did not declare", () => {
    const registry = new MetricsRegistry();
    const bytes = registry.counter("msa_fetch_bytes_total", "Bytes fetched.", ["host"]);

    expect(() => bytes.inc({ host: "example.com", scheme: "https" })).toThrow(/scheme/);
    expect(() => bytes.inc({})).toThrow(/host/);
  });

  it("escapes quotes, backslashes and newlines so the text stays parseable", () => {
    const registry = new MetricsRegistry();
    const failures = registry.counter("msa_parse_failure_total", "Parse failures by reason.", ["reason"]);
    const reason = 'a "quoted" \\ path\nand a newline';

    failures.inc({ reason });

    const [family] = parsePrometheusText(registry.render());
    assert.equal(family?.samples[0]?.labels["reason"], reason, "the value survives the round trip");
  });

  it("formats the values Prometheus reserves its own spelling for", () => {
    const registry = new MetricsRegistry();
    const probe = registry.gauge("msa_probe", "Probe values.", ["kind"]);

    probe.set(Number.POSITIVE_INFINITY, { kind: "inf" });
    probe.set(Number.NEGATIVE_INFINITY, { kind: "ninf" });
    probe.set(Number.NaN, { kind: "nan" });

    const samples = parsePrometheusText(registry.render())[0]?.samples ?? [];
    assert.equal(sampleFor(samples, "kind", "inf").value, Number.POSITIVE_INFINITY);
    assert.equal(sampleFor(samples, "kind", "ninf").value, Number.NEGATIVE_INFINITY);
    assert.ok(Number.isNaN(sampleFor(samples, "kind", "nan").value));
  });

  it("refuses a counter that would go backwards", () => {
    const registry = new MetricsRegistry();
    const counter = registry.counter("msa_work_done_total", "Completed units.");
    counter.inc();

    expect(() => counter.inc(undefined, -1)).toThrow(/counter/);
  });

  it("publishes only families someone registered", () => {
    const registry = new MetricsRegistry();
    registry.counter("msa_work_done_total", "Completed units.").inc();
    registry.gauge("msa_queue_depth", "Runs waiting.").set(1);
    registry.counter("msa_never_used_total", "Registered, never incremented.");

    assert.deepEqual(sampleNames(parsePrometheusText(registry.render())), [
      "msa_queue_depth",
      "msa_work_done_total",
    ]);
  });

  it("ends with the newline the format requires and declares the exposition version", () => {
    const registry = new MetricsRegistry();
    registry.counter("msa_work_done_total", "Completed units.").inc();

    assert.ok(registry.render().endsWith("\n"));
    assert.match(PROMETHEUS_CONTENT_TYPE, /^text\/plain; version=0\.0\.4/);
  });

  it("registers one build info family that carries the version and runtime", () => {
    const registry = new MetricsRegistry();
    registerBuildInfo(registry, { version: "0.1.0", node: "v22.23.0" });

    const [family] = parsePrometheusText(registry.render());
    assert.equal(family?.name, "msa_build_info");
    assert.equal(family?.type, "gauge");
    assert.deepEqual(family?.samples, [
      { name: "msa_build_info", labels: { version: "0.1.0", node: "v22.23.0" }, value: 1 },
    ]);
  });
});

function familiesCount(body: string): number {
  return parsePrometheusText(body).length;
}
