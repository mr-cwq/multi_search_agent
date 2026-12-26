/**
 * Continues the fixture's second run, the one created and left alone.
 *
 * Spawned by the timeline case while the browser is watching it. A separate process
 * on purpose: the events have to be written by *someone else* for the page's claim
 * ("new events appear by themselves") to be about the page rather than about its own
 * process. The API polls the same file, so what this writes is what the stream sends.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { e2eDir, repoRoot, rig } from "./make-db.mjs";
import { runPipeline } from "../../../../packages/core/dist/index.js";

const [runId] = process.argv.slice(2);
if (runId === undefined) {
  process.stderr.write("resume.mjs needs a run id\n");
  process.exit(2);
}

const root = repoRoot();
const dir = e2eDir(root);
const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));

const rigged = rig({ root, db: state.db, scriptPath: join(dir, "script.json") });

try {
  const ran = await runPipeline(runId, rigged.deps);
  if (!ran.ok) {
    process.stderr.write(`runPipeline: ${ran.error.code}: ${ran.error.message}\n`);
    process.exit(1);
  }

  process.stdout.write(`${runId} ended ${ran.value.status}\n`);
} finally {
  rigged.close();
}
