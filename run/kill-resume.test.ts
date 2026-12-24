import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { openSqliteRunStore } from "../packages/core/src/adapters/sqlite/run-store.js";

import { planAnswer, reportAnswer } from "./support/harness.js";
import { endedSteps, retriedEvents } from "./support/log.js";
import { PAGE_SENTENCE } from "./support/offline.js";

/**
 * The machine died in the middle of a round. The log the process left behind is
 * the only thing the next process has to go on, and `resume` has to read it — not
 * start over.
 *
 * Two children, no shared memory: the first is killed while a page request is in
 * flight (`taskkill /F` on Windows, `SIGKILL` elsewhere — Windows has no SIGKILL,
 * and `child.kill()` there terminates the process, which is the same thing from
 * this test's side of the fence), the second resumes the same SQLite file and the
 * same script file. The script is the assertion that matters: its cursor is how
 * many answers the model has been asked for, so a plan that was asked twice would
 * show up as a cursor of three, and a run that started over would show up as a
 * failed second plan.
 *
 * The child is `run/support/run-child.mjs` because nothing transpiles a file
 * between `spawn` and `SIGKILL`. It imports `packages/core/dist`, so this file is
 * the one part of the suite that needs `pnpm build` — `gate:s2` builds first.
 */

const CHILD = fileURLToPath(new URL("./support/run-child.mjs", import.meta.url));
const CORE_DIST = fileURLToPath(new URL("../packages/core/dist/index.js", import.meta.url));
const HOST = "kill.fixture.test";

interface ChildRun {
  readonly done: Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>;
  readonly kill: () => void;
  readonly lines: () => readonly string[];
}

function spawnChild(configPath: string): ChildRun {
  const child = spawn(process.execPath, [CHILD, configPath], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });

  return {
    done,
    kill: () => {
      // A kill an operator would recognise: `taskkill /F` on Windows, `SIGKILL`
      // elsewhere. Windows has no SIGKILL — `child.kill` there is `TerminateProcess`,
      // which is the same thing reached differently, but the platform's own verb is
      // what the ticket asks for and what a person actually types.
      if (process.platform === "win32" && child.pid !== undefined) {
        spawnSync("taskkill", ["/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
        return;
      }
      child.kill("SIGKILL");
    },
    lines: () =>
      stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
  };
}

/** Waits for a line the child prints, polling its buffer — no timers in the assertions. */
async function until(child: ChildRun, predicate: (line: string) => boolean, what: string): Promise<string> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const found = child.lines().find(predicate);
    if (found !== undefined) {
      return found;
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error(`the child never said ${what}; it said: ${child.lines().join(" | ")}`);
}

function scriptCursor(path: string): number {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { cursor?: unknown };

  return typeof parsed.cursor === "number" ? parsed.cursor : 0;
}

describe("a run whose process was killed", () => {
  it("is finished by resume, without asking the plan twice", async () => {
    if (!existsSync(CORE_DIST)) {
      throw new Error(`core is not built: ${CORE_DIST}\nRun \`pnpm build\` before the run suite.`);
    }

    const dir = mkdtempSync(join(tmpdir(), "msa-kill-"));
    const db = join(dir, "msa.sqlite");
    const scriptPath = join(dir, "script.json");
    writeFileSync(
      scriptPath,
      `${JSON.stringify(
        [
          { text: planAnswer(), usage: { inputTokens: 120, outputTokens: 40 } },
          { text: reportAnswer(), usage: { inputTokens: 120, outputTokens: 40 } },
        ],
        null,
        2,
      )}\n`,
      "utf8",
    );

    const configOf = (mode: "start" | "resume", runId?: string): string => {
      const path = join(dir, `${mode}.json`);
      writeFileSync(
        path,
        JSON.stringify({
          mode,
          db,
          host: HOST,
          question: "how does fts5 rank documents",
          parkPages: mode === "start",
          pageSentence: PAGE_SENTENCE,
          scriptPath,
          ...(runId === undefined ? {} : { runId }),
        }),
        "utf8",
      );

      return path;
    };

    const first = spawnChild(configOf("start"));
    const started = await until(first, (line) => line.startsWith("run "), "run <id>");
    const runId = started.slice("run ".length);
    // The run is now blocked on its page: the kill lands in the middle of a round.
    await until(first, (line) => line.startsWith("parked "), "parked <path>");

    first.kill();
    const killed = await first.done;
    expect(killed.stdout).not.toContain("status ");

    // The log as the machine left it: a run that looks alive and a step that looks
    // running. Nothing has been repaired yet.
    const opened = openSqliteRunStore(db);
    expect(opened.ok).toBe(true);
    if (!opened.ok) {
      return;
    }
    const before = opened.value.getRun(runId);
    opened.value.close();
    expect(before.ok).toBe(true);
    if (!before.ok) {
      return;
    }
    expect(before.value.run.status).toBe("running");
    expect(before.value.steps.filter((step) => step.status === "running")).toHaveLength(1);
    // One plan, and it already succeeded: the work that survived the kill.
    expect(before.value.steps.filter((step) => step.kind === "plan")).toHaveLength(1);

    const second = spawnChild(configOf("resume", runId));
    const resumed = await second.done;
    expect(resumed.stderr).toBe("");
    expect(resumed.stdout).toContain("status succeeded");
    expect(resumed.code).toBe(0);

    // The plan was not asked again, and the report was: two answers, in order.
    expect(scriptCursor(scriptPath)).toBe(2);

    const reopened = openSqliteRunStore(db);
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) {
      return;
    }
    const afterRun = reopened.value.getRun(runId);
    const events = reopened.value.listEvents(runId);
    reopened.value.close();
    expect(afterRun.ok).toBe(true);
    if (!afterRun.ok) {
      return;
    }

    expect(afterRun.value.run.status).toBe("succeeded");
    expect(afterRun.value.steps.filter((step) => step.kind === "plan")).toHaveLength(1);
    // The killed attempt is on the record, and so is the repair that closed it: the
    // resumer ends the dead step and counts the next attempt, with no wait — the
    // process was gone for the wait already.
    expect(retriedEvents(events.ok ? events.value : [])).toEqual([
      { stepId: "retrieve-r1", retryClass: "transport", delayMs: 0, cause: "E_INTERNAL" },
    ]);
    expect(endedSteps(events.ok ? events.value : [])).toEqual([
      "plan:succeeded",
      // The attempt the kill took, closed by the resumer, then the one that finished.
      "retrieve-r1:failed",
      "retrieve-r1:succeeded",
      "synthesize:succeeded",
      // And the gate, which is what makes the resumed run's `succeeded` a claim about
      // a judged report rather than about a draft (ADR-0021).
      "support-gate:succeeded",
    ]);
  }, 60_000);
});
