import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const repoRoot = new URL("../../", import.meta.url);

type Step = { readonly name: string; readonly run: string; readonly why: string };
type Spec = { readonly gate: string; readonly steps: readonly Step[] };

function readText(path: string): string {
  return readFileSync(new URL(path, repoRoot), "utf8");
}

function gateSpec(): Spec {
  return JSON.parse(readText("scripts/gate-steps.json")) as Spec;
}

function scripts(): Record<string, string> {
  const manifest = JSON.parse(readText("package.json")) as { scripts?: Record<string, string> };

  return manifest.scripts ?? {};
}

const CI = readText(".github/workflows/ci.yml");

/**
 * The gate is only worth trusting if the three places that describe it cannot
 * drift: the steps file, the package scripts it names, and the workflow that
 * runs it. These cases are the glue between them.
 */
describe("the S0 gate", () => {
  it("is reachable as the one command the ticket promises", () => {
    expect(scripts()["gate:s0"]).toBe("node scripts/gate.mjs");
    expect(gateSpec().gate).toBe("gate:s0");
  });

  it("declares the six steps, each naming a script that exists", () => {
    const steps = gateSpec().steps;
    const available = scripts();

    expect(steps.map((step) => step.name)).toEqual([
      "lint",
      "typecheck",
      "build",
      "test",
      "negative",
      "audit",
    ]);

    for (const step of steps) {
      const match = /^pnpm ([\w:]+)$/.exec(step.run);
      expect(match, `${step.name}: "${step.run}" must be a plain pnpm script call`).not.toBeNull();
      const script = match?.[1] ?? "";
      expect(available[script], `${step.run} is not a script in package.json`).toBeTypeOf("string");
      expect(step.why.length, `${step.name} must say why it is a gate step`).toBeGreaterThan(10);
    }
  });

  it("runs the build before the suites that spawn the built CLI", () => {
    const names = gateSpec().steps.map((step) => step.name);

    expect(names.indexOf("build")).toBeLessThan(names.indexOf("test"));
    expect(names.indexOf("build")).toBeLessThan(names.indexOf("negative"));
  });

  it("is what CI runs, on both operating systems", () => {
    expect(CI).toMatch(/run: pnpm gate:s0/);
    expect(CI).toContain("ubuntu-latest");
    expect(CI).toContain("windows-latest");
  });

  it("is not bypassed by a workflow that re-lists the steps", () => {
    const bypassed = ["lint", "typecheck", "build", "test", "negative", "audit"].filter((script) =>
      new RegExp(`run: pnpm ${script}\\s*$`, "m").test(CI),
    );

    expect(bypassed, "CI must call the gate, not repeat its steps").toEqual([]);
  });

  it("enforces coverage, so a deleted domain test turns the gate red", () => {
    const config = readText("vitest.config.ts");
    const testStep = gateSpec().steps.find((step) => step.name === "test");

    expect(testStep?.run).toBe("pnpm test:coverage");
    expect(scripts()["test:coverage"]).toContain("--coverage");
    // `pnpm test` stays threshold-free, so a single-file run is still usable.
    expect(scripts()["test"]).not.toContain("--coverage");
    expect(config).toMatch(/thresholds:\s*{/);
    expect(config).toContain("packages/core/src/domain/**/*.ts");
  });
});
