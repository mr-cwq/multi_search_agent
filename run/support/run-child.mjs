import { readFileSync } from "node:fs";

import {
  CONFIG_DEFAULTS,
  createDeterministicRewriter,
  createPipelineSteps,
  createPoliteFetcher,
  createRobotsParser,
  createRobotsPolicy,
  createRun,
  createScriptedLlmPort,
  createSemaphore,
  createSystemClock,
  migrateDatabase,
  ok,
  openSqliteEvidenceStore,
  openSqliteRunStore,
  openSqliteStepOutputStore,
  resumeRun,
  resolveTarget,
  runPipeline,
  sha256Hex,
} from "../../packages/core/dist/index.js";

/**
 * One run, in a process of its own, so a test can end it the way a machine ends:
 * killed, no unwinding, no flush, no goodbye. What it leaves behind is a real
 * SQLite log, which is the only thing the next process has to go on.
 *
 * JavaScript and `dist` on purpose: the child cannot be a TypeScript file, because
 * nothing would transpile it between `spawn` and `SIGKILL`. That is the one place
 * the run suite needs a build (`pnpm build`), and `run/kill-resume.test.ts` says so
 * when the artifact is missing.
 *
 * Only the two ends are fixtures — the model's answers (a script file) and the
 * host's bytes (a string in the config). Selection, robots, politeness, the socket
 * budget, extraction, chunking and the evidence store are the product's.
 *
 * Protocol, on stdout, one line each:
 *   run <id>        the run exists
 *   parked <path>   a page request is in flight (the state the test kills in)
 *   status <status> the run reached a terminal state
 */

function say(line) {
  process.stdout.write(`${line}\n`);
}

function die(what, error) {
  process.stderr.write(`${what}: ${String(error?.code)}: ${String(error?.message)}\n`);
  process.exit(2);
}

function must(result, what) {
  if (!result.ok) {
    die(what, result.error);
  }

  return result.value;
}

const configPath = process.argv[2];
if (configPath === undefined) {
  die("run child", { code: "E_INPUT_INVALID", message: "no config path given" });
}

const config = JSON.parse(readFileSync(configPath, "utf8"));

must(migrateDatabase(config.db), "migrateDatabase");
const runs = must(openSqliteRunStore(config.db), "openSqliteRunStore");
const outputs = must(openSqliteStepOutputStore(config.db), "openSqliteStepOutputStore");
const evidence = must(openSqliteEvidenceStore(config.db), "openSqliteEvidenceStore");

const clock = createSystemClock();
const origin = `https://${config.host}`;

/**
 * A page nobody can dial: the address is public so the SSRF gate is satisfied, and
 * the port never opens a socket, so the gate is the product's and the bytes are the
 * fixture's.
 */
const resolver = {
  resolve: () => Promise.resolve(ok(["93.184.216.34"])),
};
const resolve = (url) => resolveTarget(resolver, url);

const pageHtml = () =>
  `<html><head><title>Fixture page</title></head><body><p>${config.pageSentence}</p></body></html>`;

const port = {
  fetch: async (target) => {
    const path = new URL(target.url).pathname;

    if (path === "/robots.txt") {
      const body = new TextEncoder().encode("User-agent: *\nAllow: /\n");

      return ok({
        url: target.url,
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: (async function* () {
          yield body;
        })(),
        discard: () => undefined,
      });
    }

    say(`parked ${path}`);

    if (config.parkPages) {
      // Never resolves: the test kills the process here, which is the point.
      await new Promise(() => undefined);
    }

    const bytes = new TextEncoder().encode(pageHtml());

    return ok({
      url: target.url,
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      body: (async function* () {
        yield bytes;
      })(),
      discard: () => undefined,
    });
  },
};

const retrieval = {
  rewriter: createDeterministicRewriter(),
  // The same two ends `offline.ts` builds in TypeScript, written again because
  // nothing transpiles this file. The page *text* comes in through the config so
  // it cannot drift from `PAGE_SENTENCE`; this hit shape is the one thing two
  // fixtures say twice — keep them word for word.
  search: {
    search: (query) =>
      Promise.resolve(
        ok([
          {
            url: `${origin}/doc/0`,
            title: "Fixture page",
            snippet: config.pageSentence.slice(0, 60),
            publishedAt: null,
          },
        ]),
      ),
  },
  resolve,
  fetcher: createPoliteFetcher({
    port,
    robots: createRobotsPolicy({
      port,
      resolve,
      parser: createRobotsParser(),
      clock,
      userAgent: "msa-run-suite",
    }),
    clock,
  }),
  extractor: {
    extract: () => ({ title: "Fixture page", blocks: [config.pageSentence] }),
  },
  store: evidence,
  clock,
  hash: sha256Hex,
};

const llm = createScriptedLlmPort({ path: config.scriptPath });
const steps = must(
  createPipelineSteps({
    runs,
    outputs,
    retrieval,
    llm,
    clock,
    config: { ...CONFIG_DEFAULTS, model: "gpt-4o-mini", llm: "scripted", llmScript: config.scriptPath },
  }),
  "createPipelineSteps",
);
const slots = must(createSemaphore(1), "createSemaphore");

let runId = config.runId;

if (config.mode === "start") {
  const created = must(
    createRun(
      { store: runs, now: () => clock.now(), newRunId: () => `run_${String(Date.now())}` },
      { question: config.question, budgetUsd: 0.3, maxRounds: 1 },
    ),
    "createRun",
  );

  runId = created.run.id;
  say(`run ${runId}`);
} else {
  if (runId === undefined) {
    die("run child", { code: "E_INPUT_INVALID", message: "a resume needs a runId" });
  }

  // Zero: the test knows the process is gone, so waiting thirty seconds for a
  // heartbeat that will never come would only be politeness.
  must(resumeRun({ runs, outputs, clock, staleAfterMs: 0 }, { runId }), "resumeRun");
}

const ran = await runPipeline(runId, { runs, clock, steps, llmSlots: slots });
say(`status ${ran.ok ? ran.value.status : ran.error.code}`);

runs.close();
outputs.close();
evidence.close();
