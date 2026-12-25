import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  APP_NAME,
  loadConfig,
  openSqliteRunStore,
  openSqliteStepOutputStore,
  readConfigFile,
} from "@msa/core";
import type { AppError } from "@msa/core";

import { buildServer } from "./server.js";

/**
 * The API is a reader: it opens the database the CLI writes and answers from it,
 * with no scheduling and no runs of its own (ADR-0008). Whatever it reports is
 * what the file says — including "nothing yet", which is the honest answer to a
 * list the CLI has not filled.
 */

/** The same two names the CLI uses; an API that looked elsewhere would read nothing. */
const DEFAULT_CONFIG_PATH = "msa.config.json";
const DATABASE_FILE_NAME = "msa.sqlite";

function fail(error: AppError): never {
  process.stderr.write(`${error.code}: ${error.message}\n`);
  process.exit(1);
}

// No flags: this process is started by a supervisor, not typed at a prompt, so the
// environment and the config file are the only two sources it reads.
const file = await readConfigFile(DEFAULT_CONFIG_PATH, { required: false });
if (!file.ok) {
  fail(file.error);
}

const loaded = loadConfig({ flags: {}, env: process.env, file: file.value });
if (!loaded.ok) {
  fail(loaded.error);
}

const opened = openSqliteRunStore(join(loaded.value.dataDir, DATABASE_FILE_NAME));
if (!opened.ok) {
  fail(opened.error);
}

// The same file, a second connection: the reports live in the side table the CLI
// writes (ADR-0010), and `GET /runs/:id/report` serves them from there.
const outputs = openSqliteStepOutputStore(join(loaded.value.dataDir, DATABASE_FILE_NAME));
if (!outputs.ok) {
  opened.value.close();
  fail(outputs.error);
}

const server = buildServer({
  store: opened.value,
  outputs: outputs.value,
  // `dist/index.js` beside `apps/web/dist`: the two are siblings under the same
  // checkout and under the same `/app` in the image, so the relative walk is the
  // same in both places. An env var would be a fourth name to keep in sync with
  // where the build actually put things.
  uiRoot: resolve(fileURLToPath(new URL(".", import.meta.url)), "../../web/dist"),
  onUiMissing: (root) => {
    process.stderr.write(`the web face is not built: ${root} has no index.html\n`);
  },
});
const port = Number(process.env["PORT"] ?? 3000);
// Loopback by default: on a workstation this process answers the CLI's own
// questions, and a service that listened on every interface by accident would be a
// service somebody else can read. A container sets HOST=0.0.0.0 because there the
// loopback is the container's own, and the port map is what publishes it.
const host = process.env["HOST"] ?? "127.0.0.1";

// A read-only process still owns a WAL: closing the file is what lets the next
// writer start without recovering a log this process left half-written.
const shutdown = (): void => {
  void server.close().then(() => {
    outputs.value.close();
    opened.value.close();
  });
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

await server.listen({ port, host });
process.stdout.write(`${APP_NAME} api listening on http://${host}:${port}\n`);
