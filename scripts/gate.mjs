#!/usr/bin/env node
/**
 * `pnpm gate:s0` — the S0 exit gate, and the only definition of it.
 *
 * The steps live in `gate-steps.json` so a guard test can hold this script, the
 * package scripts it calls and the CI workflow to the same list. Running the
 * gate locally and running it in CI is the same code path on purpose: a check
 * that only exists in one of the two places drifts silently.
 *
 * Order matters and is not the ticket's listing order: `test` and `negative`
 * spawn `apps/cli/dist/index.js`, so `build` has to run before them.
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

function summarise(results) {
  write("");
  write(`${spec.gate}:`);
  for (const result of results) {
    const mark = result.ok ? "ok  " : "FAIL";
    const seconds = (result.ms / 1000).toFixed(1);
    write(`  ${mark} ${result.name.padEnd(10)} ${seconds}s  ${result.run}`);
  }
}

if (!Array.isArray(spec.steps) || spec.steps.length === 0) {
  write(`${spec.gate}: no steps declared in gate-steps.json`);
  process.exit(1);
}

const results = [];
for (const step of spec.steps) {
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
    summarise(results);
    write("");
    write(`${spec.gate} failed at "${step.name}" (exit ${String(outcome.status ?? outcome.signal)})`);
    process.exit(typeof outcome.status === "number" ? outcome.status : 1);
  }
}

summarise(results);
write("");
write(`${spec.gate} green`);
