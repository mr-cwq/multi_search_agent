import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { MetricsRegistry, MetricsReportSchema, PROMETHEUS_CONTENT_TYPE, registerBuildInfo } from "../src/index.js";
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

  it("renders a histogram as cumulative buckets, a sum and a count", () => {
    const registry = new MetricsRegistry();
    const latency = registry.histogram("msa_fetch_duration_seconds", "How long a page took.", [], [
      0.05, 0.5, 1, 5,
    ]);

    for (const seconds of [0.03, 0.4, 7]) {
      latency.observe(seconds);
    }

    const [family] = parsePrometheusText(registry.render());
    assert.equal(family?.type, "histogram");
    assert.equal(family?.name, "msa_fetch_duration_seconds");

    // Cumulative: a bucket counts every observation at or below its bound, and the
    // `+Inf` bucket is the count. A bucket that were per-bucket would make `rate()`
    // on two scrapes mean the wrong thing.
    const buckets = (family?.samples ?? []).filter(
      (sample) => sample.name === "msa_fetch_duration_seconds_bucket",
    );
    assert.deepEqual(
      buckets.map((sample) => [sample.labels["le"], sample.value]),
      [
        ["0.05", 1],
        ["0.5", 2],
        ["1", 2],
        ["5", 2],
        ["+Inf", 3],
      ],
    );

    const sum = (family?.samples ?? []).find((sample) => sample.name === "msa_fetch_duration_seconds_sum");
    const count = (family?.samples ?? []).find((sample) => sample.name === "msa_fetch_duration_seconds_count");
    assert.ok(Math.abs((sum?.value ?? 0) - 7.43) < 1e-9, "the sum is the observations added up");
    assert.equal(count?.value, 3, "the count is how many observations there were");
  });

  it("keeps histogram series apart by the labels the family declared", () => {
    const registry = new MetricsRegistry();
    const latency = registry.histogram("msa_step_duration_seconds", "How long a step took.", ["kind"], [1]);

    latency.observe(0.2, { kind: "retrieve" });
    latency.observe(3, { kind: "plan" });

    const body = registry.render();

    assert.match(body, /msa_step_duration_seconds_bucket\{kind="retrieve",le="1"\} 1/u);
    assert.match(body, /msa_step_duration_seconds_bucket\{kind="plan",le="1"\} 0/u);
    assert.match(body, /msa_step_duration_seconds_bucket\{kind="plan",le="\+Inf"\} 1/u);
    assert.match(body, /msa_step_duration_seconds_count\{kind="plan"\} 1/u);

    expect(() => latency.observe(1, { kind: "fetch", source: "brave" })).toThrow(/source/);
  });

  it("refuses bucket bounds that do not strictly increase", () => {
    const registry = new MetricsRegistry();

    expect(() => registry.histogram("msa_bad_buckets", "Order matters.", [], [1, 0.5])).toThrow(
      /bucket/,
    );
    expect(() => registry.histogram("msa_tied_buckets", "Ties are ambiguous.", [], [1, 1])).toThrow(
      /bucket/,
    );
    expect(() => registry.histogram("msa_empty_buckets", "No bounds at all.", [], [])).toThrow(
      /bucket/,
    );
  });

  it("refuses a counter whose name does not end in _total", () => {
    const registry = new MetricsRegistry();

    // Prometheus' naming convention is what makes `rate()` on a scraped counter
    // mean "per second"; a counter named otherwise invites the wrong query.
    expect(() => registry.counter("msa_source_hit", "Missing the suffix.")).toThrow(/_total/);
    expect(() => registry.counter("msa_source_hit_total", "Correct.")).toBeDefined();

    // A gauge and a histogram are not totals, so the suffix is not required of them
    // — and a gauge that claims to be one is refused by the kind, not the name.
    expect(() => registry.gauge("msa_queue_depth", "Depth.")).toBeDefined();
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

  it("snapshots what was recorded, so a run can report its own ledger", () => {
    const registry = new MetricsRegistry();
    const hits = registry.counter("msa_source_hit_total", "Hits.", ["outcome"]);
    const latency = registry.histogram("msa_run_duration_seconds", "How long.", [], [1, 5]);

    hits.inc({ outcome: "hit" }, 3);
    hits.inc({ outcome: "empty" }, 1);
    latency.observe(1);
    latency.observe(7);

    const snapshot = registry.snapshot();

    // The same numbers as the exposition, in the shape a log event can carry: a
    // scrape and a snapshot that disagreed would be two answers to one question.
    assert.deepEqual(
      snapshot.counters.map((sample) => [sample.family, sample.labels, sample.value]),
      [
        ["msa_source_hit_total", { outcome: "empty" }, 1],
        ["msa_source_hit_total", { outcome: "hit" }, 3],
      ],
    );
    assert.deepEqual(snapshot.histograms, [
      {
        family: "msa_run_duration_seconds",
        labels: {},
        bounds: [1, 5],
        bucketCounts: [1, 1],
        sum: 8,
        count: 2,
      },
    ]);
  });

  it("snapshots nothing for a family that never recorded anything", () => {
    const registry = new MetricsRegistry();
    registry.counter("msa_source_hit_total", "Hits.", ["outcome"]);
    registry.histogram("msa_run_duration_seconds", "How long.");

    // A family with no samples is not a zero: it is a family this run never used,
    // and reporting it as 0 would put a measurement nobody took into the log.
    assert.deepEqual(registry.snapshot(), { counters: [], histograms: [] });
  });

  it("merges a snapshot's counters into the same series, adding rather than replacing", () => {
    const registry = new MetricsRegistry();
    const hits = registry.counter("msa_source_hit_total", "Hits.", ["outcome"]);
    hits.inc({ outcome: "hit" }, 2);

    registry.merge({
      counters: [
        { family: "msa_source_hit_total", labels: { outcome: "hit" }, value: 3 },
        { family: "msa_source_hit_total", labels: { outcome: "empty" }, value: 1 },
      ],
      histograms: [],
    });

    assert.deepEqual(
      parsePrometheusText(registry.render())[0]?.samples.map((sample) => [sample.labels["outcome"], sample.value]),
      [
        ["empty", 1],
        ["hit", 5],
      ],
      "two scrapes' worth of the same series reads as the sum, which is what a counter is",
    );
  });

  it("merges a histogram bucket by bucket, keeping the sum, the count and the +Inf bucket in step", () => {
    const registry = new MetricsRegistry();
    registry.histogram("msa_run_duration_seconds", "How long.", [], [1, 5, 30]);
    registry.merge({
      counters: [],
      histograms: [
        // Two observations at or below 1s and one at or below 5s.
        {
          family: "msa_run_duration_seconds",
          labels: {},
          bounds: [1, 5, 30],
          bucketCounts: [1, 2, 2],
          sum: 7,
          count: 2,
        },
      ],
    });
    registry.merge({
      counters: [],
      histograms: [
        {
          family: "msa_run_duration_seconds",
          labels: {},
          bounds: [1, 5, 30],
          bucketCounts: [0, 1, 1],
          sum: 20,
          count: 1,
        },
      ],
    });

    const [family] = parsePrometheusText(registry.render());
    const buckets = (family?.samples ?? []).filter((sample) => sample.name.endsWith("_bucket"));
    const sum = (family?.samples ?? []).find((sample) => sample.name.endsWith("_sum"));
    const count = (family?.samples ?? []).find((sample) => sample.name.endsWith("_count"));

    assert.deepEqual(
      buckets.map((sample) => [sample.labels["le"], sample.value]),
      [
        ["1", 1],
        ["5", 3],
        ["30", 3],
        ["+Inf", 3],
      ],
    );
    assert.equal(sum?.value, 27, "the sums add");
    assert.equal(count?.value, 3, "the counts add, and the +Inf bucket equals it");
  });

  it("ignores a family a snapshot carries and this build does not register", () => {
    const registry = new MetricsRegistry();
    registry.counter("msa_source_hit_total", "Hits.", ["outcome"]);

    // A log is append-only: a scrape in front of an older database may meet a
    // family a previous build wrote. The scrape reports what this build declares.
    registry.merge({
      counters: [{ family: "msa_retired_total", labels: {}, value: 4 }],
      histograms: [],
    });

    assert.deepEqual(sampleNames(parsePrometheusText(registry.render())), []);
  });

  it("refuses to merge a snapshot whose buckets are not the ones it registered", () => {
    const registry = new MetricsRegistry();
    registry.histogram("msa_run_duration_seconds", "How long.", [], [1, 5]);

    expect(() =>
      registry.merge({
        counters: [],
        histograms: [
          {
            family: "msa_run_duration_seconds",
            labels: {},
            bounds: [1, 10],
            bucketCounts: [1, 1],
            sum: 6,
            count: 1,
          },
        ],
      }),
    ).toThrow(/msa_run_duration_seconds/);
  });

  it("refuses to merge a histogram into a family registered as a counter", () => {
    const registry = new MetricsRegistry();
    registry.counter("msa_source_hit_total", "Hits.", ["outcome"]);

    expect(() =>
      registry.merge({
        counters: [],
        histograms: [
          {
            family: "msa_source_hit_total",
            labels: { outcome: "hit" },
            bounds: [1],
            bucketCounts: [1],
            sum: 1,
            count: 1,
          },
        ],
      }),
    ).toThrow(/msa_source_hit_total/);
  });
});

function familiesCount(body: string): number {
  return parsePrometheusText(body).length;
}

describe("the registry's JSON report", () => {
  function registryWithThreeKinds(): MetricsRegistry {
    const registry = new MetricsRegistry();
    const hits = registry.counter("msa_source_hit_total", "Search hits per source.", ["source"]);
    hits.inc({ source: "tavily" });
    hits.inc({ source: "tavily" });
    const duration = registry.histogram("msa_run_duration_seconds", "How long a run took.", [], [1, 10]);
    duration.observe(0.5);
    registry.gauge("msa_build_info", "Build identity.", ["version"]).set(1, { version: "0.1.0" });

    return registry;
  }

  it("names every family the text declares, with the same type and the same help", () => {
    // One registry, two readers: the families in the JSON are the `# TYPE` lines the
    // text writes, so "the two read faces agree" is not a second fold to maintain.
    const registry = registryWithThreeKinds();
    const report = registry.report({ version: "0.1.0", node: "v26.15.0" });

    expect(report.families).toEqual(
      parsePrometheusText(registry.render()).map((family) => ({
        name: family.name,
        type: family.type,
        help: family.help,
      })),
    );
  });

  it("carries the same samples the snapshot does, and the build block it was given", () => {
    const registry = registryWithThreeKinds();
    const report = registry.report({ version: "0.1.0", node: "v26.15.0" });
    const snapshot = registry.snapshot();

    expect(report.counters).toEqual(snapshot.counters);
    expect(report.histograms).toEqual(snapshot.histograms);
    expect(report.build).toEqual({ version: "0.1.0", node: "v26.15.0" });
  });

  it("lists a gauge family but does not carry its value as a counter", () => {
    // A gauge is "true as this is read" and never enters the ledger (ADR-0023), so it
    // is a family with no samples here — the text keeps its value, the JSON says which
    // family was declared. Dropping the family instead would make the two sets differ.
    const report = registryWithThreeKinds().report({ version: "0.1.0", node: "v26.15.0" });

    expect(report.families.map((family) => family.name)).toContain("msa_build_info");
    expect(report.counters.map((sample) => sample.family)).not.toContain("msa_build_info");
  });

  it("leaves out a family nobody recorded, because a measurement nobody took is not zero", () => {
    const registry = new MetricsRegistry();
    registry.counter("msa_source_hit_total", "Search hits per source.", ["source"]);

    expect(registry.report({ version: "0.1.0", node: "v26.15.0" })).toEqual({
      build: { version: "0.1.0", node: "v26.15.0" },
      families: [],
      counters: [],
      histograms: [],
    });
  });

  it("reads back through the contract the browser validates with", () => {
    const report = registryWithThreeKinds().report({ version: "0.1.0", node: "v26.15.0" });

    expect(MetricsReportSchema.safeParse(report).success).toBe(true);
  });
});
