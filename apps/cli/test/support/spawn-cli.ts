import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cliEntry = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

export type CliProcess = {
  /** Resolves with the first line on stdout, which `run start` writes before any work. */
  readonly firstLine: Promise<string>;
  /** Resolves when the process is gone, with what it said and how it exited. */
  readonly done: Promise<{ code: number | null; stdout: string; stderr: string }>;
  readonly kill: (signal: NodeJS.Signals) => void;
};

export type SpawnOptions = {
  readonly env?: Record<string, string>;
  readonly cwd?: string;
};

/**
 * The CLI as a live process rather than an awaited command, because a test about
 * a signal has to have something to signal while it is still running.
 */
export function spawnCli(args: readonly string[], options: SpawnOptions = {}): CliProcess {
  if (!existsSync(cliEntry)) {
    throw new Error(`CLI entry not built: ${cliEntry}\nRun \`pnpm build\` before \`pnpm test\`.`);
  }

  const child = spawn(process.execPath, [cliEntry, ...args], {
    env: { ...process.env, ...options.env },
    cwd: options.cwd,
    windowsHide: true,
  });

  let stdout = "";
  let stderr = "";
  let settleFirst: (line: string) => void = () => undefined;
  const firstLine = new Promise<string>((resolve) => {
    settleFirst = resolve;
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    const newline = stdout.indexOf("\n");
    if (newline !== -1) {
      settleFirst(stdout.slice(0, newline));
      settleFirst = () => undefined;
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });

  return {
    firstLine,
    done,
    kill: (signal) => {
      child.kill(signal);
    },
  };
}
