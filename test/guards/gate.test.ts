import { existsSync, readdirSync, readFileSync } from "node:fs";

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

function readJson(path: string): unknown {
  return JSON.parse(readText(path)) as unknown;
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
 * steps file, the package scripts it names, the workflow that runs it in CI, the
 * workflow that runs it nightly, and the runner that flattens the chains. These
 * cases are the glue between them.
 *
 * `gate:s1` is the S1 exit: everything S0 checked, plus the regression set and the
 * latency floor. `gate:s2` is the S2 exit and adds the two suites S2 built — the
 * orchestration loop and ten questions all the way to a report. `gate:s3` is the S3
 * exit: S2 plus the suite that asks the support gate's own reason codes.
 * `gate:s4` adds the six S4 steps and is frozen (ADR-0027). `gate:s5` is the S5
 * exit: S4 verbatim, then the three web steps, so the page cannot silently take a
 * backend capability with it. `gate:s6` is the S6 exit: S5 verbatim, then the two
 * guards about the report page — no markup sink, and a face a reader can navigate.
 * `gate:s7` is the S7 exit: S6 verbatim, then the browser suite — the built page
 * loaded once against a fixture database, with no network and no model.
 * The two `:live` gates add the assertions a replay
 * cannot decide and therefore say they need a key, and refuse to run without one.
 */
describe("the stage gates", () => {
  it("is reachable as the one command each ticket promises", () => {
    expect(scripts()["gate:s0"]).toBe("node scripts/gate.mjs gate:s0");
    expect(scripts()["gate:s1"]).toBe("node scripts/gate.mjs gate:s1");
    expect(scripts()["gate:s1:live"]).toBe("node scripts/gate.mjs gate:s1:live");
    expect(scripts()["gate:s2"]).toBe("node scripts/gate.mjs gate:s2");
    expect(scripts()["gate:s2:live"]).toBe("node scripts/gate.mjs gate:s2:live");
    expect(scripts()["gate:s3"]).toBe("node scripts/gate.mjs gate:s3");
    expect(scripts()["gate:s4"]).toBe("node scripts/gate.mjs gate:s4");
    expect(scripts()["gate:s5"]).toBe("node scripts/gate.mjs gate:s5");
    expect(scripts()["gate:s6"]).toBe("node scripts/gate.mjs gate:s6");
    expect(scripts()["gate:s7"]).toBe("node scripts/gate.mjs gate:s7");
  });

  it("names every gate the runner can be asked for", () => {
    const declared = gates().map((candidate) => candidate.gate);

    expect(declared).toEqual([
      "gate:s0",
      "gate:s1",
      "gate:s1:live",
      "gate:s2",
      "gate:s2:live",
      "gate:s3",
      "gate:s4",
      "gate:s5",
      "gate:s6",
      "gate:s7",
    ]);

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
    // The run suite's kill case spawns a child that imports `packages/core/dist`.
    expect(resolve("gate:s2").names.indexOf("build")).toBeLessThan(resolve("gate:s2").names.indexOf("run"));
  });

  it("adds S2's two suites in order, before the audit and after everything they rely on", () => {
    expect(gate("gate:s2").extends).toBe("gate:s1");
    expect(resolve("gate:s2").names).toEqual([
      "lint",
      "typecheck",
      "build",
      "test",
      "negative",
      "eval",
      "run",
      "report",
      "audit",
    ]);
    expect(resolve("gate:s2").requires).toEqual([]);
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

  it("adds the live report step only to the gate that declares the keys it needs", () => {
    expect(resolve("gate:s2").requires).toEqual([]);
    expect(resolve("gate:s2:live").requires).toEqual(["MSA_API_KEY", "MSA_LLM_API_KEY"]);
    expect(resolve("gate:s2").names).not.toContain("report:live");
    expect(resolve("gate:s2:live").names).toContain("report:live");
    expect(resolve("gate:s2:live").names.indexOf("report:live")).toBeLessThan(
      resolve("gate:s2:live").names.indexOf("audit"),
    );
    expect(scripts()["test:report:live"]).toContain("vitest.report-live.config.ts");
  });

  it("requires every secret the live report suite reads, not just the search key", () => {
    // The suite is the only one that needs both: the search key finds the pages and
    // the model key pays for the calls. `requires` is the preflight, so a secret the
    // suite reads but the gate does not declare is a run that dies at the first model
    // call — or, worse, one that borrows a key of the wrong kind and passes.
    const suite = readText("report/live.test.ts");
    const required = resolve("gate:s2:live").requires;

    for (const variable of ["MSA_API_KEY", "MSA_LLM_API_KEY"]) {
      expect(suite, `the live report suite must read ${variable}`).toContain(variable);
      expect(required, `gate:s2:live must declare ${variable}`).toContain(variable);
    }

    // And the search key alone must not be what the model is handed: the adapter is
    // configured from the model's own key.
    expect(suite).toMatch(/llmApiKey:\s*model\b/);
  });

  it("keeps the live report suite out of the keyless report run", () => {
    const reportConfig = readText("vitest.report.config.ts");

    // The same pair the eval keeps: the keyless config names the live file in
    // `exclude`, and the live config includes nothing else. Either one drifting
    // makes `gate:s2` need a provider key.
    expect(reportConfig).toContain("report/live.test.ts");
    expect(readText("vitest.report-live.config.ts")).toContain('include: ["report/live.test.ts"]');
  });

  it("adds S3's claims suite after the report step and before the audit", () => {
    expect(gate("gate:s3").extends).toBe("gate:s2");
    expect(resolve("gate:s3").names).toEqual([
      "lint",
      "typecheck",
      "build",
      "test",
      "negative",
      "eval",
      "run",
      "report",
      "claims",
      "audit",
    ]);
    expect(resolve("gate:s3").requires).toEqual([]);

    // Two facts in that list are load-bearing: `claims` sits after `report` because
    // the gate suite is the third reader of the same stored report shape, and before
    // `audit` because a dependency advisory is about the tree, not about a suite —
    // an advisory that fails the gate must not be reported as a suite failure.
    const names = resolve("gate:s3").names;
    expect(names.indexOf("claims")).toBeGreaterThan(names.indexOf("report"));
    expect(names.indexOf("claims")).toBeLessThan(names.indexOf("audit"));
    expect(scripts()["test:claims"]).toContain("vitest.claims.config.ts");
  });

  it("keeps the claims suite keyless, so the gate that runs it can stay in CI", () => {
    // The suite exists to judge the gate's reason codes against damaged data. A live
    // sibling would make `gate:s3` need a key, and a step that is skipped without one
    // is the failure `requires` was written to prevent. So: no live file for it to
    // pick up, and no `claims:live` step anywhere in the chain.
    expect(existsSync(new URL("claims/live.test.ts", repoRoot))).toBe(false);
    expect(existsSync(new URL("vitest.claims-live.config.ts", repoRoot))).toBe(false);
    expect(readText("vitest.claims.config.ts")).toContain('include: ["claims/*.test.ts"]');
    expect(resolve("gate:s3").names).not.toContain("claims:live");
  });

  it("adds S4's six steps between the claims suite and the audit", () => {
    expect(gate("gate:s4").extends).toBe("gate:s3");
    expect(resolve("gate:s4").names).toEqual([
      "lint",
      "typecheck",
      "build",
      "test",
      "negative",
      "eval",
      "run",
      "report",
      "claims",
      "metrics",
      "inspect",
      "resilience",
      "configswap",
      "load",
      "secrets",
      "audit",
    ]);
    expect(resolve("gate:s4").requires).toEqual([]);

    // Each of the six sits after the step it reads from and before the audit, for
    // the same reason claims does: an advisory about the dependency tree must not
    // be reported as a suite failure.
    const names = resolve("gate:s4").names;
    for (const step of ["metrics", "inspect", "resilience", "configswap", "load", "secrets"]) {
      expect(names.indexOf(step), `${step} runs after claims`).toBeGreaterThan(names.indexOf("claims"));
      expect(names.indexOf(step), `${step} runs before audit`).toBeLessThan(names.indexOf("audit"));
    }

    // The six are declared in the order they run: `insertBefore` puts each one at the
    // audit's index, so declaration order is execution order and a reordering of the
    // JSON shows up here.
    expect(names.slice(names.indexOf("metrics"), names.indexOf("audit"))).toEqual([
      "metrics",
      "inspect",
      "resilience",
      "configswap",
      "load",
      "secrets",
    ]);
  });

  it("puts one true assertion under every S4 step on the day it lands", () => {
    // The first S4 ticket owes a gate whose steps can pass; a step that is skipped
    // until its ticket lands reports nothing about the tickets after it.
    for (const [directory, file] of [
      ["metrics", "metrics/parse.test.ts"],
      ["inspect", "inspect/read.test.ts"],
      ["resilience", "resilience/policy.test.ts"],
      ["configswap", "configswap/model.test.ts"],
      ["load", "load/concurrency.test.ts"],
      ["secrets", "test/guards/secrets.test.ts"],
    ] as const) {
      const source = readText(file);
      const config = directory === "secrets" ? null : readText(`vitest.${directory}.config.ts`);

      expect(source, `${file} must hold at least one case`).toMatch(/\bit\("/);
      expect(source, `${file} must not be skipped`).not.toMatch(/\b(?:it|describe)\.skip\(/);
      if (config !== null) {
        expect(config, `${directory} has its own include`).toContain(`include: ["${directory}/*.test.ts"]`);
      }
    }

    expect(scripts()["test:secrets"]).toContain("test/guards/secrets.test.ts");
  });

  it("adds S5's three web steps after S4's last one and before the audit", () => {
    expect(gate("gate:s5").extends).toBe("gate:s4");

    // The fifteen S4 steps have to survive verbatim and in order: `gate:s5` is the
    // 0.1.0 gate plus a web face, so "the page made a backend capability regress"
    // is a thing the machine refuses rather than a thing a reviewer remembers. The
    // audit stays last, which is why the three are inserted before it.
    const s4 = resolve("gate:s4").names;
    const s5 = resolve("gate:s5").names;

    expect(s5.slice(0, -1)).toEqual([...s4.slice(0, -1), "web:build", "web:contract", "web:unit"]);
    expect(s5.at(-1)).toBe("audit");
    expect(s5).toHaveLength(s4.length + 3);
    expect(resolve("gate:s5").requires).toEqual([]);
  });

  it("puts one true assertion under every S5 step on the day it lands", () => {
    const names = resolve("gate:s5").names;

    // All three read what `build` wrote — `vite build` produces `apps/web/dist`, and
    // `web:contract` resolves `@msa/core/browser` through `exports` to
    // `packages/core/dist`. Landing them before `build` would make the gate red for
    // a reason that is not the change under test.
    for (const step of ["web:build", "web:contract", "web:unit"]) {
      expect(names.indexOf(step), `${step} runs after build`).toBeGreaterThan(names.indexOf("build"));
      expect(names.indexOf(step), `${step} runs before audit`).toBeLessThan(names.indexOf("audit"));
    }

    // web:build is not a suite: its assertion is the shape of the artifact, and a
    // check that cannot fail asserts nothing. Both halves have to be there — the
    // script that decides, and the build command of the package it inspects, since
    // `pnpm web:build` is a filter call and the chain lives in that manifest.
    const artifactCheck = readText("scripts/assert-web-build.mjs");
    expect(artifactCheck).toMatch(/process\.exitCode = 1/);

    const webManifest = readJson("apps/web/package.json") as { scripts?: Record<string, string> };
    expect(webManifest.scripts?.["build"]).toContain("vite build");
    expect(webManifest.scripts?.["build"]).toContain("assert-web-build.mjs");

    // The two suites: their configs name their own files, every file holds at least
    // one case, and none of them is skipped to make the gate green on landing day.
    expect(readText("vitest.web-contract.config.ts")).toContain('include: ["test/web-contract/**/*.test.ts"]');
    expect(readText("apps/web/vitest.config.ts")).toContain('include: ["test/**/*.test.{ts,tsx}"]');

    const suiteFiles = [
      "test/web-contract/contract.test.ts",
      ...readdirSync(new URL("apps/web/test/", repoRoot))
        .filter((name) => /\.test\.tsx?$/.test(name))
        .map((name) => `apps/web/test/${name}`),
    ];

    expect(suiteFiles.length).toBeGreaterThan(1);

    for (const file of suiteFiles) {
      const source = readText(file);

      expect(source, `${file} must hold at least one case`).toMatch(/\bit\("/);
      expect(source, `${file} must not be skipped`).not.toMatch(/\b(?:it|describe)\.skip\(/);
    }
  });

  it("adds S6's two guard steps after S5's last one and before the audit", () => {
    expect(gate("gate:s6").extends).toBe("gate:s5");

    // S5 verbatim, then the two steps S6 built: an XSS guard and an accessibility
    // guard. Both read the page's source and its DOM, so both need the build and the
    // installed page dependencies — landing them before `web:build` would make the
    // gate red for a reason that is not the change under test.
    const s5 = resolve("gate:s5").names;
    const s6 = resolve("gate:s6").names;

    expect(s6.slice(0, -1)).toEqual([...s5.slice(0, -1), "web:xss", "web:a11y"]);
    expect(s6.at(-1)).toBe("audit");
    expect(s6).toHaveLength(s5.length + 2);
    expect(resolve("gate:s6").requires).toEqual([]);

    for (const step of ["web:xss", "web:a11y"]) {
      expect(s6.indexOf(step)).toBeGreaterThan(s6.indexOf("web:build"));
      expect(s6.indexOf(step)).toBeLessThan(s6.indexOf("audit"));
    }

    // Each script names the one file that decides it, so the gate step cannot start
    // running the whole suite and call that the guard.
    expect(scripts()["web:xss"]).toContain("test/xss.test.tsx");
    expect(scripts()["web:a11y"]).toContain("test/a11y.test.tsx");

    // And each of those files holds cases, and none of them is skipped.
    for (const file of ["apps/web/test/xss.test.tsx", "apps/web/test/a11y.test.tsx"]) {
      const source = readText(file);

      expect(source, `${file} must hold at least one case`).toMatch(/\bit\("/);
      expect(source, `${file} must not be skipped`).not.toMatch(/\b(?:it|describe)\.skip\(/);
    }
  });

  it("adds S7's browser suite after S6's guards and before the audit", () => {
    expect(gate("gate:s7").extends).toBe("gate:s6");

    const s6 = resolve("gate:s6").names;
    const s7 = resolve("gate:s7").names;

    // S6 verbatim, then the one step S7 built. Twenty-two steps in all — the
    // nineteen S5 already had (audit among them), the two S6 guards, and this one —
    // which is the number CI pays for on every pull request. The ticket that asked
    // for this said twenty; it had been counted before S6 added its two, and the
    // guard is the place where the arithmetic is kept honest.
    expect(s7.slice(0, -1)).toEqual([...s6.slice(0, -1), "web:e2e"]);
    expect(s7.at(-1)).toBe("audit");
    expect(s7).toHaveLength(s6.length + 1);
    expect(s7).toHaveLength(22);
    expect(resolve("gate:s7").requires).toEqual([]);

    // After the guards and before the audit: the browser reads the artifact `build`
    // wrote and the page the S5/S6 steps judged, and a dependency advisory is about
    // the tree rather than about a suite.
    expect(s7.indexOf("web:e2e")).toBeGreaterThan(s7.indexOf("web:a11y"));
    expect(s7.indexOf("web:e2e")).toBeLessThan(s7.indexOf("audit"));
  });

  it("puts the browser suite's own assertion under web:e2e on the day it lands", () => {
    // It has to build first: `vite preview` serves `apps/web/dist`, and a preview of
    // yesterday's artifact is a test of a page nobody ships.
    expect(scripts()["web:e2e"]).toContain("pnpm web:build");
    expect(scripts()["web:e2e"]).toContain("playwright test");

    const config = readText("apps/web/playwright.config.ts");

    // One browser, the one that was installed: asking for three is asking CI to
    // install three and asking a developer's first run to fail twice.
    expect(config).toContain('testDir: "./e2e"');
    expect(config).not.toContain('name: "firefox"');
    expect(config).not.toContain('name: "webkit"');

    // Two servers, and both of them are the point: the API over a fixture database,
    // and the built page at the product's own mount. A suite with one server would be
    // either a backend test or a page test wearing the other's name. Not reused from
    // whatever is already listening, because "it passed against a server I started
    // yesterday" is not a gate step.
    expect(config).toContain("e2e/fixtures/serve.mjs");
    expect(config).toContain("vite preview");
    expect(config).toMatch(/reuseExistingServer: false/);

    // Four cases, as the ticket counts them, and none of them skipped to make the
    // gate green on the day it lands.
    const specs = ["apps/web/e2e/read-face.spec.ts", "apps/web/e2e/live.spec.ts"];
    const cases = specs.reduce((total, file) => total + (readText(file).match(/^test\("/gm) ?? []).length, 0);

    expect(cases, "the browser suite must hold at least four cases").toBeGreaterThanOrEqual(4);
    for (const file of specs) {
      expect(readText(file), `${file} must not be skipped`).not.toMatch(/\b(?:test|describe)\.skip\(/);
    }

    // "No network" is two halves and both have to be there: the launch flag that
    // leaves an external host unroutable, and the recorder that fails the case naming
    // what was tried. Route-and-abort was the obvious guard and the wrong one — a
    // routed request is paused, and a paused `text/event-stream` is exactly the failure
    // this suite exists to catch.
    expect(config).toContain("--host-resolver-rules");
    const guard = readText("apps/web/e2e/support/env.ts");
    expect(guard).toContain('context.on("request"');
    expect(guard).toMatch(/toEqual\(\[\]\)/);
  });

  it("says the same thing in the documents a reader opens first", () => {
    // The gate is named in four documents, and until this case existed, three of them
    // were kept in step by whoever remembered. The failure this catches is the one that
    // has already happened twice: a stage lands, CI moves, and a document still tells a
    // reader that CI runs the gate of the stage before it.
    const documents = ["AGENTS.md", "GLOSSARY.md", "README.md", "docs/runbook.md"];

    for (const file of documents) {
      const source = readText(file);

      expect(source, `${file} must name the gate CI runs`).toContain("gate:s7");
      // "CI runs gate:s5" and "CI runs gate:s6" are both the same stale sentence; any
      // earlier step number within a few characters of the word CI is that sentence.
      expect(source, `${file} must not claim CI runs an earlier gate`).not.toMatch(/CI[^。\n]{0,8}gate:s[0-6]\b/);
    }
  });

  it("keeps the browser install out of the workspace, and out of a workflow-level env", () => {
    // Two failures, both already paid for once. Inside the workspace, a Playwright
    // install is half a gigabyte of third-party JavaScript that `typescript-eslint`
    // cannot parse, and both OS went red at `lint` on the run after #86 for exactly
    // that. In a workflow-level or job-level `env:`, `runner` is not an available
    // context, so GitHub rejects the file without running a single step — a failed run
    // with zero jobs and nothing in the API to read.
    const lines = CI.split("\n").filter((line) => line.includes("PLAYWRIGHT_BROWSERS_PATH"));

    expect(lines.length, "one step per place that needs the path").toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      expect(line, "the browser path may only be set on a step").toMatch(/^ {8,}PLAYWRIGHT_BROWSERS_PATH:/);
    }

    expect(CI).toContain("${{ runner.temp }}/pw-browsers");
    expect(CI, "the install must not live in the workspace").not.toContain("github.workspace");
    // Three spellings of one path — the cache's `path` and the two steps' `env` — and a
    // cache keyed against a path the install never wrote is a cache that misses every
    // time. Pinned to the identical expression so a fourth spelling cannot appear.
    expect((CI.match(/\${{ runner\.temp }}\/pw-browsers/g) ?? []).length).toBe(3);
  });

  it("is what CI runs, on both operating systems", () => {
    expect(CI).toMatch(/run: pnpm gate:s7\b/);
    expect(CI).not.toMatch(/run: pnpm gate:s7:live/);
    // `gate:s7` contains every S6 step, so CI must not also run `gate:s6` (nor any
    // lower gate): the second invocation would be the same steps paid for twice, and a
    // green lower gate next to a red higher one would say the lower stage is fine when
    // the gate that matters disagrees.
    expect(CI).not.toMatch(/run: pnpm gate:s6\b/);
    expect(CI).not.toMatch(/run: pnpm gate:s5\b/);
    expect(CI).not.toMatch(/run: pnpm gate:s4\b/);
    expect(CI).toContain("ubuntu-latest");
    expect(CI).toContain("windows-latest");
  });

  it("is not bypassed by a workflow that re-lists the steps", () => {
    const bypassed = [
      "lint",
      "typecheck",
      "build",
      "test",
      "test:coverage",
      "test:eval",
      "test:run",
      "test:report",
      "test:report:live",
      "test:claims",
      "test:metrics",
      "test:inspect",
      "test:resilience",
      "test:configswap",
      "test:load",
      "test:secrets",
      "test:live",
      "web:build",
      "web:contract",
      "web:unit",
      "web:xss",
      "web:a11y",
      "web:e2e",
      "negative",
      "audit",
      "eval",
      "live",
      "run",
      "report",
      "claims",
      "metrics",
      "inspect",
      "resilience",
      "configswap",
      "load",
      "secrets",
    ].filter((script) => new RegExp(`run: pnpm ${script}\\s*$`, "m").test(`${CI}\n${NIGHTLY}`));

    expect(bypassed, "the workflows must call the gate, not repeat its steps").toEqual([]);
  });

  it("runs both live gates and the image nightly, each job with what it needs", () => {
    expect(NIGHTLY).toMatch(/run: pnpm gate:s1:live\b/);
    expect(NIGHTLY).toMatch(/run: pnpm gate:s2:live\b/);
    expect(NIGHTLY).toMatch(/^on:\n(?:.*\n)*?\s+schedule:/m);
    expect(NIGHTLY).toMatch(/cron: "\d+ \d+ \* \* \*"/);
    // Three jobs, because a model that stops following the citation rule, a page
    // that stops being readable, and an image that no longer starts are three
    // failures with three fixes; one red must not hide the others.
    expect(NIGHTLY.match(/^\s{2}[a-z-]+:\n\s{4}name:/gm) ?? []).toHaveLength(3);
    // The keys arrive from repository secrets and reach the step as env vars, which
    // are the only names `scripts/gate.mjs` looks for. The search key is in both jobs
    // (both retrieve); the model key only in the one that spends tokens.
    expect(NIGHTLY.match(/MSA_API_KEY:\s*\$\{\{\s*secrets\.MSA_API_KEY\s*\}\}/g) ?? []).toHaveLength(2);
    expect(NIGHTLY.match(/MSA_LLM_API_KEY:\s*\$\{\{\s*secrets\.MSA_LLM_API_KEY\s*\}\}/g) ?? []).toHaveLength(1);
    expect(NIGHTLY, "the nightly must not be able to pass without a key").not.toMatch(/^\s+if:/m);
  });

  it("keeps the image job out of the gate, and out of the secrets", () => {
    // The image job is the one nightly job that calls no gate step: a Docker build
    // needs a daemon a gate step cannot assume. The other half of that trade is what
    // this asserts — it reads no secret and runs no pnpm script, so nothing about it
    // depends on a key the nightly happens to have.
    const dockerJob = NIGHTLY.slice(NIGHTLY.indexOf("\n  docker:\n"));

    expect(dockerJob, "the image job must exist").not.toBe("");
    expect(dockerJob).toMatch(/docker build/);
    expect(dockerJob).toMatch(/\/healthz/);
    expect(dockerJob).toMatch(/\/metrics/);
    // The page, which prior to S5 was a route that existed and was never asked
    // about: a build that emitted nothing, or a mount that moved, would have
    // shipped green. The literal is cross-checked against the prefix `ui.ts`
    // composes, so renaming the mount has to move both places.
    expect(dockerJob, "the image job must ask for the page").toContain("http://127.0.0.1:3000/ui");
    expect(dockerJob).toContain("grep -q '/ui/assets/'");
    // The mount `index.html` the build wrote has to carry, which is what #62's AC
    // names: a body that reaches the browser but has no place to render into is a
    // page that loads and then draws nothing.
    expect(dockerJob).toContain(`grep -q 'id="root"'`);
    expect(readText("apps/web/index.html")).toContain(`<div id="root"></div>`);
    expect(readText("apps/api/src/ui.ts")).toContain("prefix: `${UI_PREFIX}/assets/`");
    expect(dockerJob, "the image job must not read a secret").not.toMatch(/secrets\./);
    expect(dockerJob, "the image job must not call a gate step").not.toMatch(/pnpm /);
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
