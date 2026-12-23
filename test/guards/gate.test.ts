import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const repoRoot = new URL("../../", import.meta.url);

type Step = {
  readonly name: string;
  readonly run: string;
  readonly why: string;
  readonly insertBefore?: string;
};
type Gate = {
  readonly gate: string;
  readonly extends?: string;
  readonly requires?: readonly string[];
  readonly steps?: readonly Step[];
};
type Spec = { readonly gates: readonly Gate[] };

interface Resolved {
  readonly gate: string;
  readonly names: readonly string[];
  readonly requires: readonly string[];
}

function readText(path: string): string {
  return readFileSync(new URL(path, repoRoot), "utf8");
}

function gates(): readonly Gate[] {
  return (JSON.parse(readText("scripts/gate-steps.json")) as Spec).gates;
}

function gate(name: string): Gate {
  const found = gates().find((candidate) => candidate.gate === name);

  if (found === undefined) {
    throw new Error(`gate-steps.json declares no ${name}`);
  }

  return found;
}

/**
 * The gates, resolved the way `scripts/gate.mjs` resolves them: an `extends` chain
 * flattened, `insertBefore` honoured, `requires` accumulated. Duplicated here on
 * purpose — this is the guard, so it must not ask the runner what the runner does.
 */
function resolve(name: string, seen: readonly string[] = []): Resolved {
  if (seen.includes(name)) {
    throw new Error(`gate-steps.json has an extends cycle through ${name}`);
  }

  const entry = gate(name);
  const parent = entry.extends === undefined ? undefined : resolve(entry.extends, [...seen, name]);
  const names = [...(parent?.names ?? [])];

  for (const step of entry.steps ?? []) {
    const at = step.insertBefore === undefined ? -1 : names.indexOf(step.insertBefore);

    if (step.insertBefore !== undefined && at === -1) {
      throw new Error(`${name}: insertBefore "${step.insertBefore}" is not a step of the parent gate`);
    }

    if (at === -1) {
      names.push(step.name);
    } else {
      names.splice(at, 0, step.name);
    }
  }

  return {
    gate: name,
    names,
    requires: [...new Set([...(parent?.requires ?? []), ...(entry.requires ?? [])])],
  };
}

function scripts(): Record<string, string> {
  const manifest = JSON.parse(readText("package.json")) as { scripts?: Record<string, string> };

  return manifest.scripts ?? {};
}

const CI = readText(".github/workflows/ci.yml");
const NIGHTLY = readText(".github/workflows/nightly.yml");

/**
 * The gate is only worth trusting if the places that describe it cannot drift: the
 * steps file, the package scripts it names, the workflow that runs it nightly, and
 * the runner that flattens the chains. These cases are the glue between them.
 *
 * `gate:s1` is the S1 exit: everything S0 checked, plus the regression set and the
 * latency floor. `gate:s1:live` adds the two assertions a replay cannot decide and
 * therefore needs a key — it says so, and it refuses to run without one.
 */
describe("the S1 gate", () => {
  it("is reachable as the one command the ticket promises", () => {
    expect(scripts()["gate:s0"]).toBe("node scripts/gate.mjs gate:s0");
    expect(scripts()["gate:s1"]).toBe("node scripts/gate.mjs gate:s1");
    expect(scripts()["gate:s1:live"]).toBe("node scripts/gate.mjs gate:s1:live");
  });

  it("names every gate the runner can be asked for", () => {
    const declared = gates().map((candidate) => candidate.gate);

    expect(declared).toEqual(["gate:s0", "gate:s1", "gate:s1:live"]);

    for (const name of declared) {
      expect(scripts()[name], `${name} has no package script`).toBe(`node scripts/gate.mjs ${name}`);
    }
  });

  it("keeps S0's six steps unchanged under S1", () => {
    expect(gate("gate:s1").extends).toBe("gate:s0");
    expect(resolve("gate:s1").names).toEqual([
      "lint",
      "typecheck",
      "build",
      "test",
      "negative",
      "eval",
      "audit",
    ]);
  });

  it("inserts eval before the audit step, and after every step that outranks it", () => {
    const names = resolve("gate:s1").names;

    // `insertBefore` is what keeps the two gates in step: a step added to S0 lands in
    // the same relative place under S1 instead of being appended at the end.
    expect(names.indexOf("eval")).toBeGreaterThan(names.indexOf("build"));
    expect(names.indexOf("eval")).toBeGreaterThan(names.indexOf("negative"));
    expect(names.indexOf("eval")).toBeLessThan(names.indexOf("audit"));
  });

  it("declares steps that name scripts which exist, each with a reason", () => {
    const available = scripts();

    for (const entry of gates()) {
      for (const step of entry.steps ?? []) {
        const match = /^pnpm ([\w:]+)$/.exec(step.run);
        expect(match, `${entry.gate}/${step.name}: "${step.run}" must be a plain pnpm script call`).not.toBeNull();
        const script = match?.[1] ?? "";
        expect(available[script], `${step.run} is not a script in package.json`).toBeTypeOf("string");
        expect(step.why.length, `${entry.gate}/${step.name} must say why it is a gate step`).toBeGreaterThan(10);
      }
    }
  });

  it("runs the build before the suites that spawn the built CLI", () => {
    const names = resolve("gate:s1").names;

    expect(names.indexOf("build")).toBeLessThan(names.indexOf("test"));
    expect(names.indexOf("build")).toBeLessThan(names.indexOf("eval"));
    expect(names.indexOf("build")).toBeLessThan(names.indexOf("negative"));
  });

  it("adds the live suite only to the gate that declares the key it needs", () => {
    expect(resolve("gate:s0").requires).toEqual([]);
    expect(resolve("gate:s1").requires).toEqual([]);
    expect(resolve("gate:s1:live").requires).toEqual(["MSA_API_KEY"]);

    // A live step under the keyless gate would either fail everywhere or, worse, be
    // skipped and still count as green.
    expect(resolve("gate:s1").names).not.toContain("live");
    expect(resolve("gate:s1:live").names).toContain("live");
    expect(resolve("gate:s1:live").names.indexOf("live")).toBeLessThan(
      resolve("gate:s1:live").names.indexOf("audit"),
    );
    expect(scripts()["test:live"]).toContain("vitest.live.config.ts");
  });

  it("keeps the live suite out of the keyless eval run", () => {
    const evalConfig = readText("vitest.eval.config.ts");

    // Two ways to get this wrong: the eval config picks the live file up, or the live
    // file starts matching the eval include. Both make `gate:s1` need a key.
    expect(evalConfig).toContain("eval/live.test.ts");
    expect(readText("vitest.live.config.ts")).toContain('include: ["eval/live.test.ts"]');
  });

  it("is what CI runs, on both operating systems", () => {
    expect(CI).toMatch(/run: pnpm gate:s1\b/);
    expect(CI).not.toMatch(/run: pnpm gate:s1:live/);
    expect(CI).toContain("ubuntu-latest");
    expect(CI).toContain("windows-latest");
  });

  it("is not bypassed by a workflow that re-lists the steps", () => {
    const bypassed = ["lint", "typecheck", "build", "test", "negative", "audit", "eval", "live"].filter(
      (script) => new RegExp(`run: pnpm ${script}\\s*$`, "m").test(CI),
    );

    expect(bypassed, "CI must call the gate, not repeat its steps").toEqual([]);
  });

  it("runs the live gate nightly with the key from a secret", () => {
    expect(NIGHTLY).toMatch(/run: pnpm gate:s1:live\b/);
    expect(NIGHTLY).toMatch(/^on:\n(?:.*\n)*?\s+schedule:/m);
    expect(NIGHTLY).toMatch(/cron: "\d+ \d+ \* \* \*"/);
    // The key arrives from the repository secret and reaches the step as an env var,
    // which is the only name `scripts/gate.mjs` looks for.
    expect(NIGHTLY).toMatch(/MSA_API_KEY:\s*\$\{\{\s*secrets\.MSA_API_KEY\s*\}\}/);
    expect(NIGHTLY, "the nightly must not be able to pass without a key").not.toMatch(/^\s+if:/m);
  });

  it("enforces coverage, so a deleted domain test turns the gate red", () => {
    const config = readText("vitest.config.ts");
    const testStep = resolve("gate:s1").names.includes("test");

    expect(testStep).toBe(true);
    expect(scripts()["test:coverage"]).toContain("--coverage");
    // `pnpm test` stays threshold-free, so a single-file run is still usable.
    expect(scripts()["test"]).not.toContain("--coverage");
    expect(config).toMatch(/thresholds:\s*{/);
    expect(config).toContain("packages/core/src/domain/**/*.ts");
  });
});
