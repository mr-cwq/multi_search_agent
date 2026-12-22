import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import Sqlite from "better-sqlite3";

import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";

/**
 * Connection settings, applied to every connection this adapter opens.
 *
 * - `journal_mode = WAL` — readers do not block the writer, which is what lets a
 *   status read happen while a step is being appended.
 * - `busy_timeout` — the two-writer case waits instead of failing with
 *   `SQLITE_BUSY`; a busy database is backpressure, not an error to surface.
 * - `foreign_keys = ON` — SQLite ignores foreign keys unless asked, per
 *   connection, so this is the only thing that makes the event/run relation real.
 * - `synchronous = NORMAL` — the durability setting WAL is designed for: a crash
 *   cannot corrupt the database, only the very last commits are at risk.
 */
export const BUSY_TIMEOUT_MS = 5000;

export interface PragmaSettings {
  readonly journalMode: string;
  readonly busyTimeoutMs: number;
}

export interface OpenDatabaseOptions {
  /** How long a write waits for the lock before reporting `E_STORE_BUSY`. */
  readonly busyTimeoutMs?: number;
}

export function applyPragmas(db: Sqlite.Database, busyTimeoutMs: number = BUSY_TIMEOUT_MS): void {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
  db.pragma(`busy_timeout = ${String(busyTimeoutMs)}`);
}

export function readPragmas(db: Sqlite.Database): PragmaSettings {
  return {
    journalMode: String(db.pragma("journal_mode", { simple: true })),
    busyTimeoutMs: Number(db.pragma("busy_timeout", { simple: true })),
  };
}

/**
 * Opens (and, if needed, creates the directory for) one database file.
 *
 * Opening is the one place where a filesystem failure legitimately becomes an
 * `AppError`: a bad path, a locked file or a corrupt header is something the
 * caller can act on, not a bug to throw about.
 */
export function openDatabase(
  path: string,
  options: OpenDatabaseOptions = {},
): Result<Sqlite.Database, AppError> {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const db = new Sqlite(path);
    applyPragmas(db, options.busyTimeoutMs);

    return ok(db);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    return err(
      appError("E_INTERNAL", `cannot open database ${path}: ${reason}`, { path }),
    );
  }
}
