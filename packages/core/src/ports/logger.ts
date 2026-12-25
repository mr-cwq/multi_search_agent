import type { AppErrorCode } from "../domain/errors.js";

/**
 * The log surface, as the layers above the adapter see it.
 *
 * `fail` is the only way to write at error level, and its signature demands the
 * code: "a failure says why" stops being a habit reviewers enforce and becomes a
 * fact the compiler enforces. There is deliberately no `error(msg, fields)` —
 * an error line without a code cannot be written from outside this port, and a
 * guard test keeps the raw call out of the tree as well.
 *
 * The port lives here rather than beside the pino adapter because the application
 * layer writes the per-step line (`step.summary`) and may not depend on adapters
 * (ADR-0003).
 */

export interface LogSink {
  write(line: string): void;
}

export interface LogContext {
  readonly runId?: string;
  readonly stepId?: string;
}

export interface Logger {
  child(context: LogContext): Logger;
  debug(msg: string, fields?: Readonly<Record<string, unknown>>): void;
  info(msg: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(msg: string, fields?: Readonly<Record<string, unknown>>): void;
  /** The only error-level writer: the code is part of the signature, not the payload. */
  fail(code: AppErrorCode, msg: string, fields?: Readonly<Record<string, unknown>>): void;
}
