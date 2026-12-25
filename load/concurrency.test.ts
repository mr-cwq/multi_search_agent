import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  CONFIG_DEFAULTS,
  MODEL_SLOTS,
  createPipelineSteps,
  createRun,
  createScriptedLlmPort,
  createSemaphore,
  inspectRun,
  latestPublishedReport,
  migrateDatabase,
  openSqliteEvidenceStore,
  openSqliteRunStore,
  openSqliteStepOutputStore,
  runPipeline,
} from "@msa/core";
import type { EvidenceStore, LlmPort, PipelineDeps, RunStore, Semaphore, StepOutputStore } from "@msa/core";

import { createFakeClock } from "../packages/core/test/support/fake-clock.js";
import { createOfflineWorld } from "../run/support/offline.js";
import { oneRoundScript } from "../run/support/scripts.js";

/**
 * The load step of `gate:s4`: ten runs at once, in one process.
 *
 * The number S4 exits on is a bound, not a benchmark — ten concurrent runs stay
 * inside 1.5 GB resident, leave no active resource behind, and raise no unhandled
 * rejection. Three claims, three measurements, one case: they are three ways the
 * same question ("does this stay bounded?") gets answered.
 *
 * **Ten whole runs, on SQLite, each with its own temporary database.** What has to
 * be bounded is the real store — a page cache per connection, a WAL file per run, a
 * writer per run — not ten map objects in one heap. They share one model slot the
 * way one process does (`MODEL_SLOTS` is 1), so the runs queue at the model and
 * overlap everywhere else, which is the arrangement that can actually go wrong.
 *
 * The ceiling is read from RSS and not `heapUsed`: a SQLite page cache and a native
 * better-sqlite3 allocation are not on the V8 heap, and resident memory is what
 * takes a machine down.
 */

const RUNS = 10;
const RSS_CEILING_BYTES = 1.5 * 1024 * 1024 * 1024;
/** How often the sampler looks. Coarse enough not to be the load itself. */
const SAMPLE_EVERY_MS = 10;

interface LoadedRun {
  readonly runId: string;
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly evidence: EvidenceStore;
  readonly deps: PipelineDeps;
  readonly dir: string;
  close(): void;
  remove(): void;
}

/**
 * One run, assembled the way `run start` assembles one, on a database of its own.
 *
 * Nothing here is a shortcut for the load: the migration, the three SQLite stores,
 * the scheduler, the step runners and the scripted model are the production ones.
 * The two ends of the world are fake (a search table, one page), which is what keeps
 * ten runs cheap enough to call a check.
 */
function loadRun(index: number, slots: Semaphore): LoadedRun {
  const dir = mkdtempSync(join(tmpdir(), `msa-load-${String(index)}-`));
  const path = join(dir, "msa.sqlite");

  const migrated = migrateDatabase(path);
  if (!migrated.ok) {
    throw new Error(`migrateDatabase: ${migrated.error.code}: ${migrated.error.message}`);
  }

  const runs = openSqliteRunStore(path);
  const outputs = openSqliteStepOutputStore(path);
  const evidence = openSqliteEvidenceStore(path);
  if (!runs.ok || !outputs.ok || !evidence.ok) {
    const failure = !runs.ok ? runs : !outputs.ok ? outputs : evidence;
    throw new Error(`opening a store failed: ${failure.ok ? "unknown" : failure.error.code}`);
  }

  const clock = createFakeClock();
  const runId = `load_${String(index)}`;
  const created = createRun(
    { store: runs.value, now: () => clock.now(), newRunId: () => runId },
    { question: `how does fts5 rank, question ${String(index)}`, budgetUsd: CONFIG_DEFAULTS.budgetUsd },
  );
  if (!created.ok) {
    throw new Error(`createRun: ${created.error.code}: ${created.error.message}`);
  }

  // The scripted adapter keeps its cursor in this file, so ten runs sharing one
  // file would share a cursor. One each, written from the same script.
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, `${JSON.stringify(oneRoundScript(), null, 2)}\n`, "utf8");
  const llm: LlmPort = createScriptedLlmPort({ path: scriptPath });

  const host = `load.${String(index)}.test`;
  const world = createOfflineWorld({ host });
  const steps = createPipelineSteps({
    runs: runs.value,
    outputs: outputs.value,
    retrieval: world.retrievalFor(evidence.value, clock, host),
    llm,
    clock,
    config: { ...CONFIG_DEFAULTS, llm: "scripted", llmScript: scriptPath },
  });
  if (!steps.ok) {
    throw new Error(`createPipelineSteps: ${steps.error.code}: ${steps.error.message}`);
  }

  return {
    runId,
    runs: runs.value,
    outputs: outputs.value,
    evidence: evidence.value,
    deps: { runs: runs.value, clock, steps: steps.value, llmSlots: slots },
    dir,
    close: () => {
      evidence.value.close();
      outputs.value.close();
      runs.value.close();
    },
    remove: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The active resources, sorted, so two samples compare as multisets. */
function handles(): readonly string[] {
  return [...(process.getActiveResourcesInfo() ?? [])].sort();
}

describe("ten runs in one process", () => {
  it("all finish, inside the ceiling, leaving no handle and no rejection behind", async () => {
    // A task turn before the baseline: the runner's own timeout timer is
    // registered on the tick after the case starts, and a baseline sampled
    // before it would read as an extra handle at the end.
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    const before = handles();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);

    let peak = process.memoryUsage().rss;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, SAMPLE_EVERY_MS);

    const loaded: LoadedRun[] = [];
    try {
      const slots = createSemaphore(MODEL_SLOTS);
      if (!slots.ok) {
        throw new Error(`createSemaphore: ${slots.error.code}`);
      }

      for (let index = 0; index < RUNS; index += 1) {
        loaded.push(loadRun(index, slots.value));
      }

      const outcomes = await Promise.all(loaded.map(async (run) => ({ run, ran: await runPipeline(run.runId, run.deps) })));

      for (const { run, ran } of outcomes) {
        // Every run reached a verdict, and the verdict is one a finished run has:
        // ten runs that all failed at step one would finish fast and prove nothing
        // about the loop. `degraded` counts — it is a success with a hole in it
        // (ADR-0012).
        expect(ran.ok).toBe(true);
        if (ran.ok) {
          expect(["succeeded", "degraded"]).toContain(ran.value.status);
        }

        const published = latestPublishedReport(run.runs, run.outputs, run.runId);
        expect(published.ok).toBe(true);
        if (published.ok) {
          expect(published.value).not.toBeNull();
        }

        const view = inspectRun(run.runs, run.runId);
        expect(view.ok).toBe(true);
        if (view.ok) {
          expect(view.value.events.length).toBeGreaterThan(0);
          expect(view.value.events.every((event) => event.runId === run.runId)).toBe(true);
        }
      }
    } finally {
      clearInterval(sampler);
      // Closed before the handle sample: an open connection is a live resource by
      // definition, and the claim is that the runs' resources go back.
      for (const run of loaded) {
        run.close();
      }

      // One task turn for the closes to settle. `close()` is synchronous, but Node
      // unregisters some resources on the next tick, and sampling before that
      // would report a handle the run has already given up.
      await new Promise((resolve) => {
        setImmediate(resolve);
      });

      for (const run of loaded) {
        run.remove();
      }

      process.off("unhandledRejection", onRejection);
    }

    expect(peak).toBeLessThanOrEqual(RSS_CEILING_BYTES);
    // "Back to baseline, ±0" read honestly: not one resource more, and nothing
    // present that was not there before. Strict set equality is the wrong judge
    // here because the sampler sees the whole process, and the runner keeps a
    // timeout timer and a stdout write wrap of its own that come and go between
    // the two samples. What this asserts is the property that matters — the ten
    // runs gave back every connection, interval and handle they opened.
    const opened = handles().filter((kind) => !before.includes(kind));
    expect(opened).toEqual([]);
    expect(handles().length).toBeLessThanOrEqual(before.length);
    expect(rejections).toEqual([]);
  },
  240_000,
);
});
