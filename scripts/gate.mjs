#!/usr/bin/env node
/**
 * `pnpm gate:s0` / `gate:s1` / `gate:s1:live` / `gate:s2` / `gate:s2:live` /
 * `gate:s3` / `gate:s4` / `gate:s5` / `gate:s6` / `gate:s7` — the stage exit gates,
 * and the only definition of them.
 *
 * The steps live in `gate-steps.json`, one named gate per stage boundary, so a
 * guard test can hold this script, the package scripts it calls and the CI
 * workflows to the same list. Running a gate locally and running it in CI is the
 * same code path on purpose: a check that only exists in one of the two places
 * drifts silently.
 *
 * "The gate exists before the work does" is sometimes read as "land the gate red
 * and leave it red for five tickets". That reading costs the gate its meaning: a
 * step that has been failing since it was written reports nothing about the work
 * that followed. What a stage's first ticket actually owes is a gate whose every
 * step carries one assertion that is true on the day it lands; each later ticket
 * tightens its step, and none of them adds a step. The gate is fed, not opened.
 *
 * A later gate extends the one before it instead of restating it: `gate:s1` is
 * `gate:s0` plus the eval step, and `gate:s1:live` is `gate:s1` plus a step that
 * needs the network. `insertBefore` exists because the order is not the ticket's
 * listing order — `audit` is about the dependency tree and belongs last, so a
 * step appended to an inherited list has to be able to name its place.
 *
 * `requires` is a preflight, not documentation: a gate that cannot run without a
 * secret has to fail before the first step and say which variable is missing.
 * Skipping to green on a missing key is the failure mode this exists to prevent.
 *
 * Order matters within `gate:s0`: `test` and `negative` spawn
 * `apps/cli/dist/index.js`, so `build` has to run before them. `gate:s5` adds the
 * web steps after every backend step and before `audit` for the same reason the
 * S4 additions sit there: they read what `build` wrote, and an advisory about the
 * dependency tree is not a suite failure.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(readFileSync(join(here, "gate-steps.json"), "utf8"));

function write(line) {
  process.stdout.write(`${line}\n`);
}

function fail(message, code = 1) {
  write(`gate: ${message}`);
  process.exit(code);
}

/** Every gate name the file declares, for the error message and for `--list`. */
function gateNames() {
  return spec.gates.map((entry) => entry.gate);
}

/**
 * One gate, flattened: the inherited steps in order, this gate's inserted where
 * they asked to be. `requires` accumulates down the chain, because a gate that
 * cannot run without a secret inherits that need with its steps.
 */
function resolveGate(name, seen = []) {
  const entry = spec.gates.find((candidate) => candidate.gate === name);

  if (entry === undefined) {
    fail(`no gate named "${name}"; gate-steps.json declares ${gateNames().join(", ")}`);
  }

  if (seen.includes(name)) {
    fail(`gate-steps.json extends in a circle: ${[...seen, name].join(" → ")}`);
  }

  const inherited =
    entry.extends === undefined ? { steps: [], requires: [] } : resolveGate(entry.extends, [...seen, name]);
  const steps = [...inherited.steps];
  const requires = [...inherited.requires];

  for (const declared of entry.steps ?? []) {
    const { insertBefore, ...step } = declared;
    const at = insertBefore === undefined ? -1 : steps.findIndex((existing) => existing.name === insertBefore);

    if (insertBefore !== undefined && at === -1) {
      fail(`${name}: "${step.name}" asks to run before "${insertBefore}", which this gate does not have`);
    }

    if (at === -1) {
      steps.push(step);
    } else {
      steps.splice(at, 0, step);
    }
  }

  for (const variable of entry.requires ?? []) {
    if (!requires.includes(variable)) {
      requires.push(variable);
    }
  }

  return { steps, requires };
}

function summarise(name, results) {
  write("");
  write(`${name}:`);
  for (const result of results) {
    const mark = result.ok ? "ok  " : "FAIL";
    const seconds = (result.ms / 1000).toFixed(1);
    write(`  ${mark} ${result.name.padEnd(10)} ${seconds}s  ${result.run}`);
  }
}

const requested = process.argv[2];

if (requested === "--list") {
  for (const name of gateNames()) {
    write(name);
  }

  process.exit(0);
}

if (requested === undefined) {
  fail(`say which gate to run: ${gateNames().join(", ")}`, 2);
}

const gate = resolveGate(requested);

if (gate.steps.length === 0) {
  fail(`${requested} declares no steps in gate-steps.json`);
}

for (const variable of gate.requires) {
  const value = process.env[variable];

  if (value === undefined || value === "") {
    write(`${requested} needs ${variable}, which is not set.`);
    write(`  ${requested} declares ${variable} required because a step of it cannot be verified`);
    write(`  without it. The gate does not skip those steps and report green.`);
    process.exit(2);
  }
}

const results = [];
for (const step of gate.steps) {
  write("");
  write(`▶ ${step.name} — ${step.run}`);
  write(`  ${step.why}`);

  const startedAt = Date.now();
  // `shell: true` because pnpm is a .cmd shim on Windows and a binary elsewhere.
  const outcome = spawnSync(step.run, { shell: true, stdio: "inherit" });
  const ms = Date.now() - startedAt;
  const ok = outcome.status === 0;

  results.push({ ...step, ok, ms });

  if (!ok) {
    summarise(requested, results);
    write("");
    write(`${requested} failed at "${step.name}" (exit ${String(outcome.status ?? outcome.signal)})`);
    process.exit(typeof outcome.status === "number" ? outcome.status : 1);
  }
}

summarise(requested, results);
write("");
write(`${requested} green`);
