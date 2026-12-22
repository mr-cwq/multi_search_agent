import { createHash } from "node:crypto";

import type Database from "better-sqlite3";

import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";

import { openDatabase } from "./database.js";

export interface Migration {
  /** Dense and 1-based; the database's `user_version` is the last applied one. */
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/**
 * The schema, as migrations rather than as a `CREATE TABLE IF NOT EXISTS`
 * blob. Each entry is applied exactly once, in order, and its text is hashed
 * into `schema_migrations` so editing an applied migration is refused instead
 * of silently producing a database that matches neither version.
 *
 * Append only. Editing an existing entry is a data-loss bug in slow motion.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "0001-init",
    sql: `
CREATE TABLE runs (
  id          TEXT PRIMARY KEY,
  question    TEXT NOT NULL,
  status      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  max_rounds  INTEGER NOT NULL,
  budget_usd  REAL NOT NULL,
  last_seq    INTEGER NOT NULL
);

CREATE TABLE run_events (
  run_id    TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  seq       INTEGER NOT NULL,
  event_id  TEXT NOT NULL,
  at        INTEGER NOT NULL,
  payload   TEXT NOT NULL,
  PRIMARY KEY (run_id, seq),
  UNIQUE (run_id, event_id)
);

CREATE TABLE steps (
  run_id      TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  id          TEXT NOT NULL,
  kind        TEXT NOT NULL,
  input_hash  TEXT NOT NULL,
  status      TEXT NOT NULL,
  attempts    INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (run_id, id)
);

CREATE TABLE schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
`.trim(),
  },
  {
    version: 2,
    name: "0002-steps-by-status",
    sql: "CREATE INDEX steps_by_run_status ON steps (run_id, status);",
  },
];

export const KNOWN_SCHEMA_VERSION = MIGRATIONS.length;

export interface MigrationReport {
  readonly version: number;
  readonly applied: readonly string[];
}

export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

interface AppliedRow {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

function tableExists(db: Database.Database, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | undefined;

  return row !== undefined;
}

function readApplied(db: Database.Database): Map<number, AppliedRow> {
  if (!tableExists(db, "schema_migrations")) {
    return new Map();
  }

  const rows = db.prepare("SELECT version, name, checksum FROM schema_migrations").all() as AppliedRow[];

  return new Map(rows.map((row) => [row.version, row]));
}

function tooNew(databaseVersion: number, path: string): AppError {
  return appError(
    "E_STORE_SCHEMA_TOO_NEW",
    `database ${path} is at schema ${String(databaseVersion)}, this build knows ${String(KNOWN_SCHEMA_VERSION)}`,
    { databaseVersion: String(databaseVersion), knownVersion: String(KNOWN_SCHEMA_VERSION) },
  );
}

/** An applied migration whose stored checksum no longer matches its text. */
function verifyChecksums(
  applied: Map<number, AppliedRow>,
): { ok: true } | { ok: false; name: string; version: number } {
  for (const migration of MIGRATIONS) {
    const row = applied.get(migration.version);
    if (row === undefined) {
      continue;
    }

    if (row.checksum !== checksumOf(migration.sql)) {
      return { ok: false, name: migration.name, version: migration.version };
    }
  }

  return { ok: true };
}

function applyOne(db: Database.Database, migration: Migration): Result<void, AppError> {
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      // Prepared after the SQL runs: migration 0001 is what creates the table
      // this insert writes to, so preparing first would fail on an empty file.
      db.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(migration.version, migration.name, checksumOf(migration.sql), Date.now());
      db.pragma(`user_version = ${String(migration.version)}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    return err(
      appError("E_STORE_CONFLICT", `migration ${migration.name} failed: ${reason}`, {
        migration: migration.name,
      }),
    );
  }

  return ok(undefined);
}

/**
 * Brings a database up to the schema this build knows, or refuses to touch it.
 *
 * Refusal is the important half: a database written by a newer build cannot be
 * read correctly by this one, and an applied migration whose text changed would
 * make "what schema is this?" unanswerable. Both are reported, never repaired.
 */
export function migrateOn(db: Database.Database, path: string): Result<MigrationReport, AppError> {
  const databaseVersion = db.pragma("user_version", { simple: true }) as number;
  if (databaseVersion > KNOWN_SCHEMA_VERSION) {
    return err(tooNew(databaseVersion, path));
  }

  if (databaseVersion > 0 && !tableExists(db, "schema_migrations")) {
    return err(
      appError(
        "E_STORE_CONFLICT",
        `database ${path} claims schema ${String(databaseVersion)} but has no schema_migrations table`,
        { databaseVersion: String(databaseVersion) },
      ),
    );
  }

  const applied = readApplied(db);
  const verified = verifyChecksums(applied);
  if (!verified.ok) {
    return err(
      appError(
        "E_STORE_CONFLICT",
        `migration ${verified.name} has changed since it was applied to ${path}`,
        { migration: verified.name, version: String(verified.version) },
      ),
    );
  }

  const ran: string[] = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= databaseVersion) {
      continue;
    }

    const outcome = applyOne(db, migration);
    if (!outcome.ok) {
      return outcome;
    }
    ran.push(migration.name);
  }

  return ok({ version: KNOWN_SCHEMA_VERSION, applied: ran });
}

/** Opens one database file, migrates it, and closes it again. */
export function migrateDatabase(path: string): Result<MigrationReport, AppError> {
  const opened = openDatabase(path);
  if (!opened.ok) {
    return opened;
  }

  const db = opened.value;
  try {
    return migrateOn(db, path);
  } finally {
    db.close();
  }
}
