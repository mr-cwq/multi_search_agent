import { pino } from "pino";
import type { Logger as PinoLogger } from "pino";

import type { LogLevel } from "../../contracts/config.js";
import type { AppErrorCode } from "../../domain/errors.js";
import type { LogContext, Logger, LogSink } from "../../ports/logger.js";

import { scrub, scrubText } from "./redact.js";

export type { LogContext, Logger, LogSink } from "../../ports/logger.js";

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly sink: LogSink;
  /** Called when the sink refuses a line; the default shouts on stderr. */
  readonly onWriteFailure?: (error: unknown) => void;
}

/** The correlation ids travel on every line, null when there is no run yet. */
interface WireContext {
  readonly run_id: string | null;
  readonly step_id: string | null;
}

const NO_CONTEXT: WireContext = { run_id: null, step_id: null };

function defaultWriteFailure(error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  try {
    process.stderr.write(`${JSON.stringify({ level: "error", msg: "log_write_failed", reason })}\n`);
  } catch {
    // stderr is gone too; there is nowhere left to report to.
  }
}

function mergeContext(parent: WireContext, context: LogContext): WireContext {
  return {
    run_id: context.runId ?? parent.run_id,
    step_id: context.stepId ?? parent.step_id,
  };
}

export function createLogger(options: LoggerOptions): Logger {
  const onWriteFailure = options.onWriteFailure ?? defaultWriteFailure;

  const destination = {
    write: (line: string): void => {
      try {
        options.sink.write(line);
      } catch (error) {
        onWriteFailure(error);
      }
    },
  };

  const instance = pino(
    {
      level: options.level,
      base: null,
      timestamp: pino.stdTimeFunctions.epochTime,
      formatters: { level: (label) => ({ level: label }) },
    },
    destination,
  );

  return wrap(instance, NO_CONTEXT);
}

function wrap(instance: PinoLogger, context: WireContext): Logger {
  const emit = (
    level: "debug" | "info" | "warn" | "error",
    msg: string,
    fields?: Readonly<Record<string, unknown>>,
  ): void => {
    const redacted = scrub(fields ?? {}) as Record<string, unknown>;
    const payload = { ...redacted, ...context };
    instance[level](payload, scrubText(msg));
  };

  return {
    child: (child) => wrap(instance, mergeContext(context, child)),
    debug: (msg, fields) => {
      emit("debug", msg, fields);
    },
    info: (msg, fields) => {
      emit("info", msg, fields);
    },
    warn: (msg, fields) => {
      emit("warn", msg, fields);
    },
    // The code is written beside the message rather than folded into it, so a
    // reader can filter on `code` and a guard can grep for it.
    fail: (code: AppErrorCode, msg: string, fields) => {
      emit("error", msg, { ...fields, code });
    },
  };
}
