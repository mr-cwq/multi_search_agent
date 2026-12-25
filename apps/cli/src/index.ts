import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  APP_NAME,
  APP_VERSION,
  HEARTBEAT_EVERY_MS,
  MODEL_SLOTS,
  appError,
  beatRun,
  collectMetrics,
  createCassetteCollector,
  createLlmFromConfig,
  createLiveRetrieval,
  createLogger,
  createPipelineSteps,
  createRetrievalMetrics,
  createRunLedger,
  createRun,
  createSearchFromConfig,
  createSemaphore,
  createSystemClock,
  createTelemetry,
  describeEvent,
  err,
  exitCodeFor,
  exitCodeOfStatus,
  expectedRunOf,
  exportedEvents,
  failuresOf,
  inspectRun,
  loadConfig,
  loadOtelSdk,
  markdownOf,
  maskSecrets,
  maskedLocations,
  migrateDatabase,
  MetricsRegistry,
  newRunId,
  openCassetteStore,
  openSqliteEvidenceStore,
  openSqliteRunStore,
  openSqliteStepOutputStore,
  ok,
  readConfigFile,
  readReport,
  recordRetrieval,
  reportJsonOf,
  resumeRun,
  runPipeline,
  scrubText,
  scrubbedLine,
  SEARCH_SOURCE_ENV,
  sha256Hex,
  telemetryConfigOf,
} from "@msa/core";
import type {
  AppError,
  AppErrorCode,
  Config,
  LlmPort,
  Logger,
  LogSink,
  Result,
  SearchPort,
  SqliteEvidenceStore,
  SqliteRunStore,
  SqliteStepOutputStore,
  StepFailure,
} from "@msa/core";

import { createInterrupt } from "./interrupt.js";
import { watchRunEvents } from "./progress.js";

const DEFAULT_CONFIG_PATH = "msa.config.json";
const DATABASE_FILE_NAME = "msa.sqlite";

/**
 * The second Ctrl-C is the operator insisting. The run's verdict is already on
 * disk by then (the first signal wrote it before aborting), so this exit only
 * ends a process that is stuck unwinding, and it keeps the conventional
 * "terminated by SIGINT" code rather than pretending the run failed.
 */
const SECOND_SIGINT_EXIT = 130;

const USAGE = [
  "usage: msa <command> [options]",
  "",
  `  ${APP_NAME} v${APP_VERSION}`,
  "",
  "commands:",
  "  config show            print the effective configuration",
  "  db migrate             create or upgrade the run database",
  "  run create --question  create a run and print its id",
  "  run start --question   create a run, run it to a report, and stream its events",
  "  run resume <run-id>     continue a run from its log, where it stopped",
  "  run report <run-id>     print the report a run published (Markdown, or --json)",
  "  inspect <run-id>        print a run's status and event timeline, and what failed",
  "  export <run-id>         write a run's event log as JSONL (stdout, or --out)",
  "  metrics                 print every run's metrics as Prometheus text",
  "  search --query <text>   search the web and print the hits as JSON",
  "  eval record             run one question live and write a cassette",
  "",
  "exit codes:",
  "  0  the run succeeded — with or without degrades; a degraded run is a success",
  "  1  the run failed, no report exists (E_REPORT_NOT_FOUND), or the program hit an unexpected error",
  "  2  the input was refused before a run started",
  "  3  the run stopped: the budget could not pay for the next step",
  "  4  the run was cancelled",
  "  5  a source refused us (robots.txt, size, media type)",
  "",
  "options:",
  "  -h, --help             show this help",
  "  -v, --version          print the version",
  "  --config <path>        config file to read (default: msa.config.json)",
  "  --db <path>            database file (default: <data-dir>/msa.sqlite)",
  "  --question <text>      the question a new run researches",
  "  --query <text>         the query a search sends",
  "  --json                 print `run report` as report.json instead of Markdown",
  "  --out <path>           the cassette directory `eval record` writes, or the file `export` writes",
  "  --base-url <url>       LLM endpoint",
  "  --model <name>         model id",
  "  --search-source <src>  brave | fixture (default: brave)",
  "  --log-level <level>    debug | info | warn | error",
  "  --data-dir <path>      where runs are stored",
  "  --budget-usd <amount>  per-run cost ceiling",
  "  --stale-after <ms>     how silent a log must be before `run resume` takes it (default: 30000)",
  "",
  "Secrets are read from the environment only (MSA_API_KEY).",
].join("\n");

/**
 * `parseArgs` reports its own `ERR_PARSE_ARGS_*` codes. Only the unknown-option
 * case gets its own code; everything else it raises is a malformed value
 * (missing argument, argument given to a boolean flag, ambiguous prefix).
 */
const PARSE_ARG_CODES: Readonly<Record<string, AppErrorCode>> = {
  ERR_PARSE_ARGS_UNKNOWN_OPTION: "E_INPUT_INVALID_OPTION",
};

type Values = Record<string, string | boolean | undefined>;

function parseCli(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      config: { type: "string" },
      db: { type: "string" },
      question: { type: "string" },
      query: { type: "string" },
      json: { type: "boolean" },
      out: { type: "string" },
      "base-url": { type: "string" },
      model: { type: "string" },
      "search-source": { type: "string" },
      "log-level": { type: "string" },
      "data-dir": { type: "string" },
      "budget-usd": { type: "string" },
      "stale-after": { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
}

function codeForParseFailure(error: unknown): AppErrorCode {
  if (typeof error === "object" && error !== null && "code" in error) {
    const nodeCode = error.code;
    // Anything that is not parseArgs' own failure is a bug in this program,
    // and must not be reported as a user input error.
    if (typeof nodeCode === "string" && nodeCode.startsWith("ERR_PARSE_ARGS_")) {
      return PARSE_ARG_CODES[nodeCode] ?? "E_INPUT_INVALID_VALUE";
    }
  }

  return "E_INTERNAL";
}

function report(error: AppError): number {
  process.stderr.write(`msa: ${error.code}: ${error.message}\n`);

  return exitCodeFor(error.code);
}

function stringFlags(values: Values): Record<string, string> {
  const flags: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string") {
      flags[key] = value;
    }
  }

  return flags;
}

/**
 * The configuration every command shares: the file (when asked for), the
 * environment, then the flags. `config show` prints it; `db migrate` uses its
 * `dataDir` to find the database.
 */
async function effectiveConfig(values: Values): Promise<Result<Config, AppError>> {
  const named = typeof values["config"] === "string" ? values["config"] : undefined;
  const file = await readConfigFile(named ?? DEFAULT_CONFIG_PATH, { required: named !== undefined });
  if (!file.ok) {
    return file;
  }

  return loadConfig({ flags: stringFlags(values), env: process.env, file: file.value });
}

async function showConfig(values: Values): Promise<number> {
  const loaded = await effectiveConfig(values);
  if (!loaded.ok) {
    return report(loaded.error);
  }

  process.stdout.write(`${JSON.stringify(maskSecrets(loaded.value), null, 2)}\n`);

  return 0;
}

/**
 * Where the database lives: `--db` when given, otherwise `<data-dir>/msa.sqlite`.
 * Shared by every command that touches the store, so "which file" has one answer.
 */
function databasePath(values: Values, config: Config): string {
  return typeof values["db"] === "string"
    ? resolve(values["db"])
    : resolve(join(config.dataDir, DATABASE_FILE_NAME));
}

/** Logs are diagnostics: they go to stderr as JSON lines, so stdout stays pipeable. */
const STDERR_SINK: LogSink = {
  write: (line) => {
    process.stderr.write(line);
  },
};

function isoTime(at: number): string {
  return new Date(at).toISOString();
}

/** The logger every run-scoped command shares, so `run_id` cannot go missing. */
function runLogger(config: Config, runId: string): Logger {
  return createLogger({ level: config.logLevel, sink: STDERR_SINK }).child({ runId });
}

/**
 * Load the config, open the store, hand both to `work`, close whatever happens.
 * Every command that touches the database does exactly this, and doing it twice
 * by hand is how one of them ends up leaking a connection or skipping a close.
 */
async function withStore(
  values: Values,
  work: (store: SqliteRunStore, config: Config) => number | Promise<number>,
): Promise<number> {
  const loaded = await effectiveConfig(values);
  if (!loaded.ok) {
    return report(loaded.error);
  }

  const opened = openSqliteRunStore(databasePath(values, loaded.value));
  if (!opened.ok) {
    return report(opened.error);
  }

  try {
    return await work(opened.value, loaded.value);
  } finally {
    opened.value.close();
  }
}

/**
 * Creating and upgrading the database is a command, not a side effect of
 * starting up: a schema change should be something an operator runs and can
 * read the result of, and a refused migration should be visible on stderr with
 * a non-zero exit instead of surfacing as a runtime failure later.
 */
async function migrateDb(values: Values): Promise<number> {
  const loaded = await effectiveConfig(values);
  if (!loaded.ok) {
    return report(loaded.error);
  }

  const path = databasePath(values, loaded.value);

  const reportOfMigration = migrateDatabase(path);
  if (!reportOfMigration.ok) {
    return report(reportOfMigration.error);
  }

  const { applied, version } = reportOfMigration.value;
  if (applied.length === 0) {
    process.stdout.write(`database ${path} up to date at schema ${String(version)}\n`);

    return 0;
  }

  for (const name of applied) {
    process.stdout.write(`applied ${name}\n`);
  }
  process.stdout.write(`database ${path} at schema ${String(version)}\n`);

  return 0;
}

/**
 * The spine's write half: config → use case → SQLite. The command prints the id
 * and nothing else on stdout, so `msa run create … | xargs msa inspect` works;
 * the log line on stderr carries the same `run_id` the caller just received.
 */
async function createRunCommand(values: Values): Promise<number> {
  const question = typeof values["question"] === "string" ? values["question"] : undefined;
  if (question === undefined) {
    return report(appError("E_INPUT_INVALID_VALUE", "run create needs --question", { field: "question" }));
  }

  return withStore(values, (store, config) => {
    const created = createRun({ store, now: () => Date.now(), newRunId }, { question, budgetUsd: config.budgetUsd });
    if (!created.ok) {
      return report(created.error);
    }

    const { run } = created.value;
    runLogger(config, run.id).info("run.created", {
      event: "run.created",
      seq: "1",
      question_chars: String(run.question.length),
    });

    process.stdout.write(`${run.id}\n`);

    return 0;
  });
}

/**
 * The three stores one run is driven over, opened together so `run start` and
 * `run resume` cannot disagree about which file they read or which they close.
 */
interface RunStores {
  readonly outputs: SqliteStepOutputStore;
  readonly evidence: SqliteEvidenceStore;
}

async function withRunStores(
  values: Values,
  config: Config,
  work: (stores: RunStores) => Promise<number>,
): Promise<number> {
  const path = databasePath(values, config);
  const outputs = openSqliteStepOutputStore(path);
  if (!outputs.ok) {
    return report(outputs.error);
  }

  const evidence = openSqliteEvidenceStore(path);
  if (!evidence.ok) {
    outputs.value.close();

    return report(evidence.error);
  }

  try {
    return await work({ outputs: outputs.value, evidence: evidence.value });
  } finally {
    evidence.value.close();
    outputs.value.close();
  }
}

/**
 * The output side table alone, opened and closed the way every store-touching
 * command does. `run report` reads no evidence: it asks the same reader the API
 * asks, and that reader needs the run log and the artifacts, nothing else.
 */
function withOutputStore(
  values: Values,
  config: Config,
  work: (outputs: SqliteStepOutputStore) => number,
): number {
  const opened = openSqliteStepOutputStore(databasePath(values, config));
  if (!opened.ok) {
    return report(opened.error);
  }

  try {
    return work(opened.value);
  } finally {
    opened.value.close();
  }
}

/** What driving one run needs: the stores, and the two things it spends. */
interface DriveParams {
  readonly store: SqliteRunStore;
  readonly config: Config;
  readonly stores: RunStores;
  readonly search: SearchPort;
  readonly llm: LlmPort;
  readonly runId: string;
}

/**
 * The door every command that spends has to pass: a search source and a model.
 * Checked once, from the config, and only where the answer decides whether work
 * starts — a finished run is not asked for either.
 *
 * It hands back ports rather than a key, because since S4-09 "which search" is
 * `config.searchSource` and the provider's key is only one of the two answers
 * (`fixture` wants a directory instead). A command that took the key itself would
 * have to know that, which is exactly the knowledge this function exists to hold.
 */
function spendOf(config: Config): Result<{ search: SearchPort; llm: LlmPort }, AppError> {
  const search = createSearchFromConfig(config);
  if (!search.ok) {
    return search;
  }

  const llm = createLlmFromConfig(config);
  if (!llm.ok) {
    return llm;
  }

  return ok({ search: search.value, llm: llm.value });
}

/**
 * The whole loop for a run that exists: run the pipeline, stream what it does,
 * and exit on what it became.
 *
 * The first line on stdout is `run <id>` and it is written before any work starts,
 * so an operator (or a script) knows which run to inspect while it is still
 * running. Everything after it is the run's own log: sentences on a terminal, JSON
 * lines in a pipe. The exit code is the terminal status's, not the process's mood:
 * `degraded` is a success and exits 0 (ADR-0012).
 *
 * Shared with `run resume`, because the second half of a run is the same half: the
 * only difference between starting and continuing is who decided that the log
 * should grow.
 */
async function driveRun(params: DriveParams): Promise<number> {
  const { store, config, stores, search, llm, runId } = params;
  const clock = createSystemClock();
  // Tracing is read once, at the top of the run: an endpoint that is not a URL is
  // a config mistake, and the run refuses it here rather than at the first span.
  const telemetryConfig = telemetryConfigOf(process.env);
  if (!telemetryConfig.ok) {
    return report(telemetryConfig.error);
  }
  const logger = runLogger(config, runId);
  const telemetry = createTelemetry({
    config: telemetryConfig.value,
    warn: (message, fields) => {
      logger.warn(message, fields);
    },
    load: loadOtelSdk,
  });
  await telemetry.start();
  // One registry per run, not per process: a `run.metrics` event claims what *this*
  // run saw, and a process-wide registry would answer for every run the process
  // ever held. The retrieval counts into the same one, so a run's log and its
  // ledger describe the same work.
  const registry = new MetricsRegistry();
  const retrieval = createLiveRetrieval({
    // Where the search dials (and whether it dials at all) was decided by
    // `createSearchFromConfig`, from `config.searchSource`. The wiring above this
    // line takes a port and never asks which one it got.
    search,
    store: stores.evidence,
    clock,
    metrics: createRetrievalMetrics(registry),
  });
  const steps = createPipelineSteps({
    runs: store,
    outputs: stores.outputs,
    retrieval,
    llm,
    clock,
    config,
    telemetry,
  });
  if (!steps.ok) {
    return report(steps.error);
  }

  const slots = createSemaphore(MODEL_SLOTS);
  if (!slots.ok) {
    return report(slots.error);
  }

  const tty = process.stdout.isTTY === true;
  process.stdout.write(`run ${runId}\n`);

  const watcher = watchRunEvents(store, runId, {
    tty,
    write: (chunk) => {
      process.stdout.write(chunk);
    },
  });

  // Ctrl-C lands here. The verdict is written before the abort, so the run
  // cannot be left looking alive; a second Ctrl-C says the unwind is stuck
  // and the operator means it, so the process exits without waiting further.
  const controller = new AbortController();
  const interrupt = createInterrupt({
    runs: store,
    clock,
    runId,
    controller,
    warn: (line) => {
      process.stderr.write(line);
    },
  });
  let signals = 0;
  const onSigint = (): void => {
    signals += 1;
    if (signals > 1) {
      process.exit(SECOND_SIGINT_EXIT);
    }
    interrupt("SIGINT");
  };
  process.on("SIGINT", onSigint);

  // The lease a resumer reads: while this process lives, its log keeps moving, so
  // a `run resume` here would be refused instead of racing a second writer.
  const beat = (): void => {
    const written = beatRun({ runs: store, clock }, runId);
    if (!written.ok) {
      logger.debug("run.heartbeat_failed", {
        event: "run.heartbeat_failed",
        code: written.error.code,
      });
    }
  };
  const heartbeat = setInterval(beat, HEARTBEAT_EVERY_MS);
  heartbeat.unref();
  // One beat at once, not in five seconds: a resumed process repairs a log that
  // was stale by definition, and the first thing it must do is stop looking dead.
  beat();

  let ran: Awaited<ReturnType<typeof runPipeline>>;
  try {
    ran = await runPipeline(runId, {
      runs: store,
      clock,
      steps: steps.value,
      llmSlots: slots.value,
      signal: controller.signal,
      ledger: createRunLedger({ registry }),
      telemetry,
      logger,
    });
  } finally {
    clearInterval(heartbeat);
    process.off("SIGINT", onSigint);
    watcher.stop();
    // The exporter may still hold spans; a shutdown is how they land before the
    // process exits. It cannot fail the run.
    await telemetry.shutdown();
    // The last events land after the pipeline's last await, so the tail is
    // printed here rather than waited for by the timer.
    watcher.drain();
  }

  if (!ran.ok) {
    return report(ran.error);
  }

  if (tty) {
    process.stdout.write(
      `status ${ran.value.status}  rounds ${String(ran.value.rounds)}  degraded ${String(ran.value.degraded.length)}\n`,
    );
  }

  logger.info("run.finished", {
    event: "run.finished",
    status: ran.value.status,
    rounds: String(ran.value.rounds),
    degraded: String(ran.value.degraded.length),
  });

  return exitCodeOfStatus(ran.value.status);
}

/**
 * Create the run, then drive it. The key and the model are checked before the run
 * exists: a machine without either fails here, not three steps into a paid run.
 */
async function runStartCommand(values: Values): Promise<number> {
  const question = typeof values["question"] === "string" ? values["question"].trim() : "";
  if (question === "") {
    return report(appError("E_INPUT_INVALID_VALUE", "run start needs --question", { field: "question" }));
  }

  return withStore(values, async (store, config) => {
    const spend = spendOf(config);
    if (!spend.ok) {
      return report(spend.error);
    }

    return withRunStores(values, config, async (stores) => {
      const clock = createSystemClock();
      const created = createRun(
        { store, now: () => clock.now(), newRunId },
        { question, budgetUsd: config.budgetUsd },
      );
      if (!created.ok) {
        return report(created.error);
      }

      return driveRun({
        store,
        config,
        stores,
        search: spend.value.search,
        llm: spend.value.llm,
        runId: created.value.run.id,
      });
    });
  });
}

/**
 * How long a log must have been silent before `run resume` may take it.
 *
 * The default (thirty seconds) is a guess about a process nobody can see. An
 * operator who watched the process die has a fact instead of a guess, and
 * `--stale-after 0` is how they say so; the flag only shortens the wait, it does
 * not let a resume ignore a log that is genuinely moving a second later.
 */
function staleAfterOf(values: Values): Result<number | undefined, AppError> {
  const raw = values["stale-after"];
  if (raw === undefined) {
    return ok(undefined);
  }

  if (typeof raw !== "string" || !/^\d+$/u.test(raw)) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `--stale-after must be a whole number of milliseconds, got "${String(raw)}"`, {
        field: "stale-after",
      }),
    );
  }

  return ok(Number(raw));
}

/**
 * Continue a run from its log.
 *
 * The repair happens before the drive: `resumeRun` decides whether the log may be
 * continued at all (a finished run is answered with, a log that moved a moment ago
 * belongs to a live process) and leaves every step in a state the pipeline can
 * carry on from. What it does not do is run anything — this command and
 * `run start` end in the same `driveRun`, so a resumed run prints and exits like
 * the run it is.
 */
async function runResumeCommand(values: Values, runId: string | undefined): Promise<number> {
  if (runId === undefined || runId.trim() === "") {
    return report(appError("E_INPUT_INVALID_VALUE", "run resume needs a run id", { field: "runId" }));
  }

  const staleAfter = staleAfterOf(values);
  if (!staleAfter.ok) {
    return report(staleAfter.error);
  }

  return withStore(values, (store, config) =>
    withRunStores(values, config, async (stores) => {
      // The repair is store-only, so it comes before the key and the model: asking
      // a finished run for its status must not require a machine able to spend.
      const clock = createSystemClock();
      const resumed = resumeRun(
        {
          runs: store,
          outputs: stores.outputs,
          clock,
          ...(staleAfter.value === undefined ? {} : { staleAfterMs: staleAfter.value }),
        },
        { runId },
      );
      if (!resumed.ok) {
        return report(resumed.error);
      }

      if (resumed.value.kind === "finished") {
        // Nothing ran, so the first line is still owed: a script that pipes
        // `run resume` should read `run <id>` whether or not there was work.
        process.stdout.write(`run ${runId}\n`);
        if (process.stdout.isTTY === true) {
          process.stdout.write(`status ${resumed.value.status}  already finished\n`);
        }
        runLogger(config, runId).info("run.finished", {
          event: "run.finished",
          status: resumed.value.status,
          resumed: "false",
        });

        return exitCodeOfStatus(resumed.value.status);
      }

      const spend = spendOf(config);
      if (!spend.ok) {
        return report(spend.error);
      }

      runLogger(config, runId).info("run.resumed", {
        event: "run.resumed",
        reclaimed: String(resumed.value.reclaimed.length),
        reopened: String(resumed.value.reopened.length),
      });

      return driveRun({
        store,
        config,
        stores,
        search: spend.value.search,
        llm: spend.value.llm,
        runId,
      });
    }),
  );
}

/**
 * The failures block of `inspect`: one line per failed step, or one line saying
 * there are none.
 *
 * S4-08 asks for three things a reader of a dead run cannot do without — which
 * step, which code, and when it first went wrong — and this is where they are
 * printed. The block is never omitted: "no failures" is an answer, and a reader
 * that has to infer it from silence is a reader guessing.
 */
function failureLines(failures: readonly StepFailure[]): readonly string[] {
  if (failures.length === 0) {
    return ["failures none"];
  }

  return [
    `failures ${String(failures.length)}`,
    ...failures.map((failure) => {
      const detail =
        failure.detail === undefined ? "-" : maskedLocations(scrubText(failure.detail));
      const code = failure.code === undefined ? "-" : failure.code;

      return [
        `  ${failure.stepId}`,
        `kind=${failure.kind}`,
        `attempts=${String(failure.attempts)}`,
        `first_failed=${isoTime(failure.at)}`,
        `code=${code}`,
        `detail=${detail}`,
      ].join(" ");
    }),
  ];
}

/**
 * The spine's read half. A separate process, a separate connection: if the id
 * printed a moment ago resolves here, the run is genuinely on disk.
 */
async function inspectCommand(values: Values, runId: string | undefined): Promise<number> {
  if (runId === undefined || runId.trim() === "") {
    return report(appError("E_INPUT_INVALID_VALUE", "inspect needs a run id", { field: "runId" }));
  }

  return withStore(values, (store, config) => {
    const view = inspectRun(store, runId);
    if (!view.ok) {
      return report(view.error);
    }

    const { run, steps, events } = view.value;
    const failures = failuresOf(steps, events);
    const lines = [
      `run ${run.id}`,
      `status ${run.status}`,
      `created ${isoTime(run.createdAt)}`,
      `steps ${String(steps.length)}`,
      `events ${String(events.length)}`,
      ...events.map((event) => `  ${describeEvent(event)}`),
      ...failureLines(failures),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);

    runLogger(config, run.id).info("run.inspected", {
      event: "run.inspected",
      events: String(events.length),
      steps: String(steps.length),
      failures: String(failures.length),
    });

    return 0;
  });
}

/**
 * `msa export`: the run's log as JSONL, so a failure can be handed to someone who
 * has neither the database nor this tool.
 *
 * Two exits, one payload. stdout by default so `msa export <id> | jq` works, and
 * `--out` for the case that is worth keeping. Nothing is written until the whole
 * log is in hand: half a file beside an error is worse than no file, and a pipe
 * would carry both. Every line goes through the logger's own scrubber — an export
 * is exactly as clean as the log it came from, or it is a second leak surface.
 */
async function exportCommand(values: Values, runId: string | undefined): Promise<number> {
  const id = runId?.trim() ?? "";
  if (id === "") {
    return report(appError("E_INPUT_INVALID_VALUE", "export needs a run id", { field: "runId" }));
  }

  return withStore(values, async (store, config) => {
    const exported = exportedEvents(store, id);
    if (!exported.ok) {
      return report(exported.error);
    }

    const body = `${exported.value.map(scrubbedLine).join("\n")}\n`;
    const out = typeof values["out"] === "string" ? values["out"] : undefined;

    if (out === undefined) {
      process.stdout.write(body);
    } else {
      await writeFile(out, body, "utf8");
    }

    runLogger(config, id).info("run.exported", {
      event: "run.exported",
      events: String(exported.value.length),
      destination: out === undefined ? "stdout" : "file",
    });

    return 0;
  });
}

/**
 * The report half of the read surface: whatever the run published, printed as the
 * document a reader asked for — Markdown by default, `report.json` with `--json`.
 *
 * Two entries, one reader. The API route calls the same `readReport` and writes the
 * same `reportJsonOf` bytes, so "the report" cannot be one thing here and another
 * over HTTP. The command writes nothing to stdout on failure: half a report beside
 * an error code is worse than neither, and a pipe would carry both.
 */
async function runReportCommand(values: Values, runId: string | undefined): Promise<number> {
  const id = runId?.trim() ?? "";
  if (id === "") {
    return report(appError("E_INPUT_INVALID_VALUE", "run report needs a run id", { field: "runId" }));
  }

  const asJson = values["json"] === true;

  return withStore(values, (store, config) =>
    withOutputStore(values, config, (outputs) => {
      const read = readReport(store, outputs, id);
      if (!read.ok) {
        return report(read.error);
      }

      const published = read.value;
      process.stdout.write(asJson ? reportJsonOf(published) : `${markdownOf(published)}\n`);

      runLogger(config, id).info("run.reported", {
        event: "run.reported",
        format: asJson ? "json" : "markdown",
        claims: String(published.sections.reduce((total, section) => total + section.claims.length, 0)),
      });

      return 0;
    }),
  );
}

/**
 * The search half of the spine, and the only command that spends a secret.
 *
 * The key is checked before anything else happens, so a machine without one
 * fails as `E_INPUT_INVALID` with exit 2 and says which variable to set — not as
 * a 401 from a provider half a second later. What lands on stdout is the hits as
 * JSON, one document, so it can be piped into `jq` or read by the next stage.
 */
async function searchCommand(values: Values): Promise<number> {
  const query = typeof values["query"] === "string" ? values["query"].trim() : "";
  if (query === "") {
    return report(appError("E_INPUT_INVALID_VALUE", "search needs --query", { field: "query" }));
  }

  const loaded = await effectiveConfig(values);
  if (!loaded.ok) {
    return report(loaded.error);
  }

  const search = createSearchFromConfig(loaded.value);
  if (!search.ok) {
    return report(search.error);
  }

  const hits = await search.value.search(query);
  if (!hits.ok) {
    return report(hits.error);
  }

  process.stdout.write(`${JSON.stringify({ query, hits: hits.value }, null, 2)}\n`);

  return 0;
}

/**
 * The read half of the metrics, without a server: the same fold `/metrics`
 * serves, printed to stdout (ADR-0023).
 *
 * Printing rather than writing a file is what makes it usable in a pipeline —
 * `msa metrics | promtool check metrics`, a diff between two databases, a cron
 * job that scrapes the file into a textfile collector — and it is why this prints
 * bytes rather than a summary: two read surfaces that disagreed about a header or
 * a newline would be two answers to one question.
 */
async function metricsCommand(values: Values): Promise<number> {
  return withStore(values, (store) => {
    const collected = collectMetrics({
      source: store,
      build: { version: APP_VERSION, node: process.version },
    });
    if (!collected.ok) {
      return report(collected.error);
    }

    process.stdout.write(collected.value.render());

    return 0;
  });
}

/**
 * Recording a cassette from a live run: the whole production chain — a real key,
 * a real provider, real sockets, robots.txt and politeness included — with the
 * two ports that touch the outside world wrapped so their answers are kept.
 *
 * This is the entry point `eval/README.md` points at when a cassette has to be
 * made from something other than the authored corpus. `pnpm eval:seed` covers the
 * corpus itself, because that recording must be reproducible and a live search is
 * not.
 */
async function evalRecordCommand(values: Values): Promise<number> {
  const question = typeof values["question"] === "string" ? values["question"].trim() : "";
  if (question === "") {
    return report(appError("E_INPUT_INVALID_VALUE", "eval record needs --question", { field: "question" }));
  }

  const outValue = values["out"];
  const out = typeof outValue === "string" ? resolve(outValue) : undefined;
  if (out === undefined) {
    return report(appError("E_INPUT_INVALID_VALUE", "eval record needs --out <dir>", { field: "out" }));
  }

  const loaded = await effectiveConfig(values);
  if (!loaded.ok) {
    return report(loaded.error);
  }

  const collector = createCassetteCollector();

  // A recording run is always the provider: the collector tees provider exchanges
  // into `search.json`, so a fixture source would have nothing to tee and this
  // command would write an empty cassette that looks like a recording. Refusing is
  // the honest answer — the alternative is to build the provider behind the
  // operator's back, which is the "quietly searched another source" failure S4-09
  // exists to remove.
  if (loaded.value.searchSource !== "brave") {
    return report(
      appError(
        "E_INPUT_INVALID_VALUE",
        `eval record records from the provider, but ${SEARCH_SOURCE_ENV} is "${loaded.value.searchSource}"`,
        { key: "searchSource", allowed: "brave" },
      ),
    );
  }

  const search = createSearchFromConfig(loaded.value, { collector });
  if (!search.ok) {
    return report(search.error);
  }

  const recorded = await recordRetrieval(
    question,
    undefined,
    createLiveRetrieval({ search: search.value }),
    collector,
  );

  if (!recorded.ok) {
    return report(recorded.error);
  }

  const { cassette, retrieval } = recorded.value;

  openCassetteStore(out).save(cassette, expectedRunOf(retrieval, sha256Hex));

  process.stdout.write(
    [
      `recorded ${out}`,
      `question ${question}`,
      `documents ${String(retrieval.documents.length)}`,
      `evidence ${String(retrieval.evidence.length)}`,
      `fetches ${String(retrieval.fetches.succeeded)}/${String(retrieval.fetches.attempted)}`,
      `exchanges ${String(cassette.exchanges.length)}`,
      `skips ${String(retrieval.skips.length)}`,
    ].join("\n") + "\n",
  );

  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseCli>;
  try {
    parsed = parseCli(argv);
  } catch (error) {
    const code = codeForParseFailure(error);
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`msa: ${code}: ${message}\n`);

    return exitCodeFor(code);
  }

  const { values, positionals } = parsed;

  if (values.version === true) {
    process.stdout.write(`${APP_VERSION}\n`);

    return 0;
  }

  if (values.help === true || positionals.length === 0) {
    process.stdout.write(`${USAGE}\n`);

    return 0;
  }

  const [command, argument] = positionals;
  // A function, not a value: building the message must not write to stderr on
  // the happy path, which is what an eagerly evaluated default would do.
  const unknownCommand = (): number =>
    report(appError("E_INPUT_INVALID", `unknown command "${positionals.join(" ")}"`));

  switch (command) {
    case "config":
      return argument === "show" ? showConfig(values) : unknownCommand();
    case "db":
      return argument === "migrate" ? migrateDb(values) : unknownCommand();
    case "run":
      switch (argument) {
        case "create":
          return createRunCommand(values);
        case "start":
          return runStartCommand(values);
        case "resume":
          return runResumeCommand(values, positionals[2]);
        case "report":
          return runReportCommand(values, positionals[2]);
        default:
          return unknownCommand();
      }
    case "search":
      return searchCommand(values);
    case "eval":
      return argument === "record" ? evalRecordCommand(values) : unknownCommand();
    case "inspect":
      return inspectCommand(values, argument);
    case "export":
      return exportCommand(values, argument);
    case "metrics":
      // No argument: the fold covers every run, and narrowing it would be a second
      // way to ask the same question.
      return argument === undefined ? metricsCommand(values) : unknownCommand();
    default:
      return unknownCommand();
  }
}

process.exitCode = await main(process.argv.slice(2));


