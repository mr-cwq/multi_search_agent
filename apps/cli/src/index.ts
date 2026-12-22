import { parseArgs } from "node:util";

import { APP_NAME, APP_VERSION, exitCodeFor } from "@msa/core";
import type { AppErrorCode } from "@msa/core";

const USAGE = [
  "usage: msa <command> [options]",
  "",
  `  ${APP_NAME} v${APP_VERSION}`,
  "",
  "options:",
  "  -h, --help     show this help",
  "  -v, --version  print the version",
].join("\n");

/**
 * `parseArgs` reports its own `ERR_PARSE_ARGS_*` codes. Only the unknown-option
 * case gets its own code; everything else it raises is a malformed value
 * (missing argument, argument given to a boolean flag, ambiguous prefix).
 */
const PARSE_ARG_CODES: Readonly<Record<string, AppErrorCode>> = {
  ERR_PARSE_ARGS_UNKNOWN_OPTION: "E_INPUT_INVALID_OPTION",
};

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

function main(argv: readonly string[]): number {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.version === true) {
      process.stdout.write(`${APP_VERSION}\n`);
      return 0;
    }

    process.stdout.write(`${USAGE}\n`);
    return 0;
  } catch (error) {
    const code = codeForParseFailure(error);
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`msa: ${code}: ${message}\n`);
    return exitCodeFor(code);
  }
}

process.exitCode = main(process.argv.slice(2));
