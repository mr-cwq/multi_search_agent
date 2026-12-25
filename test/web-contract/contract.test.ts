import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as barrel from "@msa/core";
import * as door from "@msa/core/browser";

/**
 * The four assertions that make `@msa/core/browser` a door rather than a copy
 * (ADR-0025). It runs against `dist`, because that is what Vite bundles, and it
 * imports the barrel too — which is the one place allowed to, and the reason this
 * suite is not under `apps/web/test`.
 */

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

describe("the browser door is the same objects", () => {
  it("hands out the same literals the barrel does", () => {
    // Not `toBe`: what matters first is that the two lists say the same thing. A
    // copied array that happens to be equal today is the failure this catches.
    expect(door.RUN_STATUSES).toEqual(barrel.RUN_STATUSES);
    expect(door.STEP_STATUSES).toEqual(barrel.STEP_STATUSES);
    expect(door.RUN_TRANSITIONS).toEqual(barrel.RUN_TRANSITIONS);
    expect(door.STEP_TRANSITIONS).toEqual(barrel.STEP_TRANSITIONS);
    expect(door.STEP_REOPENABLE).toEqual(barrel.STEP_REOPENABLE);
    expect(door.UNSUPPORTED_REASONS).toEqual(barrel.UNSUPPORTED_REASONS);
    expect(door.APP_ERROR_CODES).toEqual(barrel.APP_ERROR_CODES);
    expect(door.ERROR_REGISTRY).toEqual(barrel.ERROR_REGISTRY);
    expect(door.METRIC_NAMES).toEqual(barrel.METRIC_NAMES);
    expect(door.METRIC_FAMILIES).toEqual(barrel.METRIC_FAMILIES);
  });

  it("hands out the same schema and function objects, not a second implementation", () => {
    // Here `toBe` is the assertion: the door re-exports, so the identity is the
    // proof that there is exactly one schema and one `describeEvent` in the build.
    expect(door.RunSchema).toBe(barrel.RunSchema);
    expect(door.RunSnapshotSchema).toBe(barrel.RunSnapshotSchema);
    expect(door.StepSchema).toBe(barrel.StepSchema);
    expect(door.RunEventSchema).toBe(barrel.RunEventSchema);
    expect(door.RunEventPayloadSchema).toBe(barrel.RunEventPayloadSchema);
    expect(door.MetricsReportSchema).toBe(barrel.MetricsReportSchema);
    expect(door.ReportAnswerSchema).toBe(barrel.ReportAnswerSchema);
    expect(door.ReportStatsSchema).toBe(barrel.ReportStatsSchema);
    expect(door.ClaimSchema).toBe(barrel.ClaimSchema);
    expect(door.CitationSchema).toBe(barrel.CitationSchema);
    // S6: the published document is one schema, and the Markdown a reader copies
    // is one function — the same object on both sides, not a second rendering.
    expect(door.ReportDocumentSchema).toBe(barrel.ReportDocumentSchema);
    expect(door.markdownOf).toBe(barrel.markdownOf);
    expect(door.describeEvent).toBe(barrel.describeEvent);
    expect(door.usageOf).toBe(barrel.usageOf);
    expect(door.failuresOf).toBe(barrel.failuresOf);
    expect(door.stepTimingsOf).toBe(barrel.stepTimingsOf);
    expect(door.categoryOf).toBe(barrel.categoryOf);
  });

  it("names nothing the barrel does not also export", () => {
    // A name that only the door has would be a widening nobody reviewed against
    // the barrel — and the door's whole promise is that it is a subset.
    const only = Object.keys(door).filter((name) => !(name in barrel));

    expect(only).toEqual([]);
  });
});

describe("the web face cannot reach the barrel", () => {
  it("imports nothing from @msa/core or a path inside the package", () => {
    const offenders: string[] = [];

    for (const file of sourcesUnder("apps/web/src").concat(sourcesUnder("apps/web/test"))) {
      const text = readFileSync(join(repoRoot, file), "utf8");
      for (const [, specifier] of text.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
        if (specifier === undefined) {
          continue;
        }
        const isBarrel = specifier === "@msa/core";
        const isDeep =
          specifier.startsWith("@msa/core/") && specifier !== "@msa/core/browser";
        const isPath =
          specifier.includes("packages/core/src") || specifier.includes("packages/core/dist");

        if (isBarrel || isDeep || isPath) {
          offenders.push(`${file}: ${specifier}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe("the published path points at a build", () => {
  it("resolves ./browser to two files that the build actually wrote", () => {
    const manifest = JSON.parse(
      readFileSync(join(repoRoot, "packages", "core", "package.json"), "utf8"),
    ) as { exports: Record<string, { types?: string; default?: string }> };
    const entry = manifest.exports["./browser"];

    const types = entry?.types ?? "";
    const runtime = entry?.default ?? "";

    expect(types).toMatch(/^\.\/dist\/.+\.d\.ts$/);
    expect(runtime).toMatch(/^\.\/dist\/.+\.js$/);

    for (const file of [types, runtime]) {
      expect(
        existsSync(join(repoRoot, "packages", "core", file)),
        `${file} is named by exports but was not built`,
      ).toBe(true);
    }
  });
});

/** Source files under a directory, as repo-relative posix paths. */
function sourcesUnder(directory: string): readonly string[] {
  return readdirSync(join(repoRoot, directory), { recursive: true, encoding: "utf8" })
    .map((entry) => `${directory}/${entry.split("\\").join("/")}`)
    .filter((entry) => /\.tsx?$/.test(entry))
    .sort();
}
