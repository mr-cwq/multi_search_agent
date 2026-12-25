import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { APP_ERROR_CODES } from "../src/domain/errors.js";
import { MetricsRegistry } from "../src/observability/metrics.js";
import {
  EVIDENCE_KINDS,
  FETCH_BYTE_KINDS,
  RETRIEVAL_METRIC_NAMES,
  SOURCE_FAIL_REASONS,
  SOURCE_OUTCOMES,
  boundedLabel,
  createRetrievalMetrics,
} from "../src/observability/retrieval-metrics.js";

/**
 * The cardinality guard.
 *
 * A label whose value comes from data is how a scrape dies: one series per URL,
 * per query, per error message. These cases pin both directions — everything the
 * families emit is on the whitelist, and everything on the whitelist is emitted,
 * so a value added in one place and not the other fails here rather than in
 * production. The door itself (`boundedLabel`) is tested too, because "we would
 * notice" is only true if something notices.
 */

interface LabelValue {
  readonly family: string;
  readonly label: string;
  readonly value: string;
}

/** `msa_x{label="value"} 1` → one entry per label pair, from the exposition itself. */
function labelValues(exposition: string): readonly LabelValue[] {
  const out: LabelValue[] = [];

  for (const line of exposition.split("\n")) {
    if (line === "" || line.startsWith("#")) {
      continue;
    }

    const match = /^(?<family>[a-zA-Z_:][a-zA-Z0-9_:]*)\{(?<labels>[^}]*)\}\s/u.exec(line);

    if (match?.groups === undefined) {
      continue;
    }

    for (const pair of match.groups["labels"]?.split(",") ?? []) {
      const [label, quoted] = pair.split("=");

      if (label !== undefined && quoted !== undefined) {
        out.push({
          family: match.groups["family"] ?? "",
          label,
          value: quoted.replace(/^"|"$/gu, ""),
        });
      }
    }
  }

  return out;
}

function valuesOf(rows: readonly LabelValue[], family: string, label: string): ReadonlySet<string> {
  return new Set(
    rows.filter((row) => row.family === family && row.label === label).map((row) => row.value),
  );
}

describe("retrieval metrics", () => {
  it("emits exactly the whitelisted label values, and nothing else", () => {
    const registry = new MetricsRegistry();
    const metrics = createRetrievalMetrics(registry);

    metrics.sourceHit(3);
    metrics.sourceHit(0);
    for (const code of APP_ERROR_CODES) {
      metrics.sourceFail(code);
    }
    // The fourth reason is not any code's: a skipped query never reached a code.
    metrics.sourceCircuitOpen();
    metrics.fetchBytes(4096);
    metrics.evidence(7, 2);

    const rows = labelValues(registry.render());
    const families = new Set(rows.map((row) => row.family));

    for (const name of Object.values(RETRIEVAL_METRIC_NAMES)) {
      assert.equal(families.has(name), true, `${name} was never registered`);
    }

    assert.deepEqual(
      valuesOf(rows, RETRIEVAL_METRIC_NAMES.sourceHit, "outcome"),
      new Set(SOURCE_OUTCOMES),
    );
    assert.deepEqual(
      valuesOf(rows, RETRIEVAL_METRIC_NAMES.sourceFail, "reason"),
      new Set(SOURCE_FAIL_REASONS),
    );
    assert.deepEqual(
      valuesOf(rows, RETRIEVAL_METRIC_NAMES.fetchBytes, "kind"),
      new Set(FETCH_BYTE_KINDS),
    );
    assert.deepEqual(
      valuesOf(rows, RETRIEVAL_METRIC_NAMES.evidenceCount, "kind"),
      new Set(EVIDENCE_KINDS),
    );
  });

  it("carries no label whose value could come from a URL, a query or a message", () => {
    const registry = new MetricsRegistry();
    const metrics = createRetrievalMetrics(registry);

    metrics.sourceHit(1);
    metrics.sourceFail("E_SEARCH_FAILED");
    metrics.fetchBytes(1);
    metrics.evidence(1, 0);

    const rows = labelValues(registry.render());

    assert.equal(rows.length > 0, true);
    for (const row of rows) {
      assert.match(row.value, /^[a-z_]+$/u, `${row.label}="${row.value}" is not an enum value`);
    }
  });

  it("refuses a label value nobody registered", () => {
    assert.throws(
      () => boundedLabel("outcome", SOURCE_OUTCOMES, "partial"),
      /metric label outcome has no value "partial"/u,
    );
    assert.equal(boundedLabel("outcome", SOURCE_OUTCOMES, "hit"), "hit");
  });

  it("counts bytes as they are reported and keeps the two evidence gauges apart", () => {
    const registry = new MetricsRegistry();
    const metrics = createRetrievalMetrics(registry);

    metrics.fetchBytes(100);
    metrics.fetchBytes(23);
    metrics.evidence(5, 2);

    const exposition = registry.render();

    assert.match(exposition, /msa_fetch_bytes_total\{kind="page"\} 123/u);
    assert.match(exposition, /msa_evidence_count\{kind="kept"\} 5/u);
    assert.match(exposition, /msa_evidence_count\{kind="near_duplicate"\} 2/u);
  });
});
