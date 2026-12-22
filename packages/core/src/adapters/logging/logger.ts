import { pino } from "pino";
import type { Logger as PinoLogger } from "pino";

import type { LogLevel } from "../../contracts/config.js";

import { scrub, scrubText } from "./redact.js";

export interface LogSink {
  write(line: string): void;
}

export interface LogContext {
  readonly runId?: string;
  readonly stepId?: string;
}

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly sink: LogSink;
  /** Called when the sink refuses a line; the default shouts on stderr. */
  readonly onWriteFailure?: (error: unknown) => void;
}

export interface Logger {
  child(context: LogContext): Logger;
  debug(msg: string, fields?: Readonly<Record<string, unknown>>): void;
  info(msg: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(msg: string, fields?: Readonly<Record<string, unknown>>): void;
  error(msg: string, fields?: Readonly<Record<string, unknown>>): void;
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
    error: (msg, fields) => {
      emit("error", msg, fields);
    },
  };
}
