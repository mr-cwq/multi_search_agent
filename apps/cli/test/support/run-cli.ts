import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cliEntry = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

export type CliOutcome = {
  code: number;
  stdout: string;
  stderr: string;
};

/**
 * Runs the built CLI as a real process. Exits are observed, not simulated:
 * the ticket is about the binary a user actually gets.
 */
export async function runCli(args: readonly string[]): Promise<CliOutcome> {
  if (!existsSync(cliEntry)) {
    throw new Error(`CLI entry not built: ${cliEntry}\nRun \`pnpm build\` before \`pnpm test\`.`);
  }

  return new Promise((resolve) => {
    execFile(process.execPath, [cliEntry, ...args], (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}
