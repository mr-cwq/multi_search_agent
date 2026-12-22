import { parseArgs } from "node:util";
import { join, resolve } from "node:path";

import {
  APP_NAME,
  APP_VERSION,
  appError,
  exitCodeFor,
  loadConfig,
  maskSecrets,
  migrateDatabase,
  readConfigFile,
} from "@msa/core";
import type { AppError, AppErrorCode, Config, Result } from "@msa/core";

const DEFAULT_CONFIG_PATH = "msa.config.json";
const DATABASE_FILE_NAME = "msa.sqlite";

const USAGE = [
  "usage: msa <command> [options]",
  "",
  `  ${APP_NAME} v${APP_VERSION}`,
  "",
  "commands:",
  "  config show            print the effective configuration",
  "  db migrate             create or upgrade the run database",
  "",
  "options:",
  "  -h, --help             show this help",
  "  -v, --version          print the version",
  "  --config <path>        config file to read (default: msa.config.json)",
  "  --db <path>            database file (default: <data-dir>/msa.sqlite)",
  "  --base-url <url>       LLM endpoint",
  "  --model <name>         model id",
  "  --log-level <level>    debug | info | warn | error",
  "  --data-dir <path>      where runs are stored",
  "  --budget-usd <amount>  per-run cost ceiling",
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
      "base-url": { type: "string" },
      model: { type: "string" },
      "log-level": { type: "string" },
      "data-dir": { type: "string" },
      "budget-usd": { type: "string" },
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

  const path =
    typeof values["db"] === "string" ? resolve(values["db"]) : resolve(join(loaded.value.dataDir, DATABASE_FILE_NAME));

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

  const command = positionals.join(" ");
  if (command === "config show") {
    return showConfig(values);
  }

  if (command === "db migrate") {
    return migrateDb(values);
  }

  return report(appError("E_INPUT_INVALID", `unknown command "${command}"`));
}

process.exitCode = await main(process.argv.slice(2));
