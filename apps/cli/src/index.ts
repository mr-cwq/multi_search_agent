import { parseArgs } from "node:util";

import { APP_NAME, APP_VERSION } from "@msa/core";

const USAGE = [
  "usage: msa <command> [options]",
  "",
  `  ${APP_NAME} v${APP_VERSION}`,
  "",
  "options:",
  "  -h, --help     show this help",
  "  -v, --version  print the version",
].join("\n");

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
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`msa: ${message}\n`);
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
