import { createServer } from "node:http";
import type { Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openSqliteRunStore } from "@msa/core";

import { spawnCli } from "./support/spawn-cli.js";

/** How long Ctrl-C may take to become an exited process. The ticket's bar is 1s. */
const SIGINT_BUDGET_MS = 1_000;

let workspace: string;
let dbPath: string;
let site: Server;
let requests = 0;

/**
 * A site that accepts the connection and then says nothing, forever. This is the
 * shape of a hung provider, and the only shape in which "did the abort actually
 * stop the work" is a question with an observable answer.
 */
async function startHangingSite(): Promise<string> {
  site = createServer(() => {
    requests += 1;
    // Deliberately no write, no end, no timeout: the caller must abort.
  });

  await new Promise<void>((resolve) => {
    site.listen(0, "127.0.0.1", resolve);
  });

  const address = site.address();
  if (address === null || typeof address === "string") {
    throw new Error("the hanging site did not get a port");
  }

  return `http://127.0.0.1:${String(address.port)}/v1`;
}

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "msa-cancel-"));
  dbPath = join(workspace, "msa.sqlite");
  requests = 0;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    site.closeAllConnections();
    site.close(() => {
      resolve();
    });
  });
  await rm(workspace, { recursive: true, force: true });
});

/** A config file that points the model at the hanging site. */
async function configPointingAt(baseUrl: string): Promise<string> {
  const path = join(workspace, "msa.config.json");
  await writeFile(path, JSON.stringify({ configVersion: 1, baseUrl, llm: "openai", logLevel: "error" }));

  return path;
}

describe("msa run start under Ctrl-C", () => {
  /**
   * SIGINT cannot be delivered to another process on Windows: `child.kill` there
   * terminates it instead of raising the signal, so there is nothing to observe.
   * The handler's own ordering is covered cross-platform in `interrupt.test.ts`.
   */
  it.skipIf(process.platform === "win32")(
    "writes cancelled, stops the request, and exits 4 within a second",
    async () => {
      const baseUrl = await startHangingSite();
      const config = await configPointingAt(baseUrl);

      const cli = spawnCli(
        ["run", "start", "--question", "why does the provider hang?", "--db", dbPath, "--config", config],
        {
          env: { MSA_API_KEY: "test-key", MSA_LLM_API_KEY: "test-key" },
          cwd: workspace,
        },
      );

      const first = await cli.firstLine;
      const runId = first.replace(/^run /, "");
      expect(first).toMatch(/^run run_[0-9a-f]{12}$/);

      // The run is now blocked on the hanging model call: wait until it has asked.
      while (requests === 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const askedBeforeCancel = requests;

      const at = Date.now();
      cli.kill("SIGINT");
      const settled = await cli.done;
      const took = Date.now() - at;

      expect(settled.code).toBe(4);
      expect(took).toBeLessThan(SIGINT_BUDGET_MS);
      // A cancelled run asks its provider nothing more.
      expect(requests).toBe(askedBeforeCancel);

      const opened = openSqliteRunStore(dbPath);
      expect(opened.ok).toBe(true);
      if (!opened.ok) {
        return;
      }
      const snapshot = opened.value.getRun(runId);
      opened.value.close();
      expect(snapshot.ok).toBe(true);
      if (!snapshot.ok) {
        return;
      }
      expect(snapshot.value.run.status).toBe("cancelled");
    },
    20_000,
  );
});
