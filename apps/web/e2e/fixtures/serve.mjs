/**
 * The API the e2e suite reads, over the fixture database.
 *
 * One command, in this order, because the order is the whole point: the database is
 * built first (`make-db.mjs`), then the API is started on it. Playwright waits for
 * `/healthz`, so a page can never load against a half-built fixture.
 *
 * The API takes no flags (`apps/api/src/index.ts`): the directory it reads is
 * `MSA_DATA_DIR`, and the port is `PORT`. The e2e ports are the suite's own
 * (`E2E_API_PORT`, default 3100), so a developer's `:3000` can be running beside it.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";

import { buildFixture, e2eDir, repoRoot } from "./make-db.mjs";

const root = repoRoot();
const port = process.env["E2E_API_PORT"] ?? "3100";

const state = await buildFixture(root);
process.stdout.write(
  `e2e fixture: ${state.reportRun} (report), ${state.runningRun} (running) and ${state.blockedRun} (untouched)\n`,
);

const child = spawn(process.execPath, [join(root, "apps", "api", "dist", "index.js")], {
  stdio: "inherit",
  env: {
    ...process.env,
    MSA_DATA_DIR: e2eDir(root),
    PORT: port,
    HOST: "127.0.0.1",
  },
});

// Playwright stops the server with SIGTERM. Forwarding it is what lets the API close
// its two connections and the WAL checkpoint, instead of leaving a log for the next
// writer to recover.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    child.kill(signal);
  });
}

child.once("exit", (code, signal) => {
  process.exit(code ?? (signal === null ? 0 : 1));
});
