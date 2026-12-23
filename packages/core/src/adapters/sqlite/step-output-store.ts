import type Sqlite from "better-sqlite3";

import { canonicalJson } from "../../domain/canonical-json.js";
import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import { acceptOutput, isStepKind, outputKeyTaken } from "../../domain/step-output.js";
import type { StepOutput, StepOutputDraft } from "../../domain/step-output.js";
import type { StepOutputStore } from "../../ports/step-output-store.js";

import { sha256Hex } from "../ids/hash.js";
import { deepFreeze } from "../shared/deep-freeze.js";
import { openDatabase, readPragmas } from "./database.js";
import type { OpenDatabaseOptions } from "./database.js";
import { migrateOn } from "./migrations.js";

interface StepOutputRow {
  readonly run_id: string;
  readonly step_id: string;
  readonly kind: string;
  readonly input_hash: string;
  readonly output_hash: string;
  readonly schema_version: number;
  readonly payload_json: string;
  readonly created_at: number;
}

/** The port, plus what only a durable store can answer: how and when to close it. */
export interface SqliteStepOutputStore extends StepOutputStore {
  close(): void;
  /** `"wal"` in normal operation; asserted by the adapter's tests. */
  journalMode(): string;
  busyTimeout(): number;
}

function missingOutput(runId: string, stepId: string): AppError {
  return appError("E_STORE_NOT_FOUND", `step ${stepId} of ${runId} has no stored output`, {
    runId,
    stepId,
  });
}

/**
 * Reads one row back into an output by running it through the same acceptance
 * the writer ran: the digest recorded in the row must be the digest of the row's
 * own content. A row edited behind the store's back therefore reads as a
 * conflict rather than as a plausible-looking output.
 */
function readRow(row: StepOutputRow): Result<StepOutput, AppError> {
  if (!isStepKind(row.kind)) {
    return err(
      appError(
        "E_STORE_SCHEMA_TOO_NEW",
        `step ${row.step_id} of ${row.run_id} produced a ${row.kind} output, which this build does not know`,
        { runId: row.run_id, stepId: row.step_id, kind: row.kind },
      ),
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    return err(
      appError("E_STORE_CONFLICT", `step ${row.step_id} of ${row.run_id} has an unreadable payload`, {
        runId: row.run_id,
        stepId: row.step_id,
      }),
    );
  }

  const accepted = acceptOutput(
    {
      runId: row.run_id,
      stepId: row.step_id,
      kind: row.kind,
      inputHash: row.input_hash,
      schemaVersion: row.schema_version,
      payload,
      createdAt: row.created_at,
    },
    sha256Hex,
  );
  if (!accepted.ok) {
    return accepted;
  }

  if (accepted.value.outputHash !== row.output_hash) {
    return err(
      appError(
        "E_STORE_CONFLICT",
        `step ${row.step_id} of ${row.run_id} is stored as ${row.output_hash} but its content is ${accepted.value.outputHash}`,
        { runId: row.run_id, stepId: row.step_id, held: row.output_hash, computed: accepted.value.outputHash },
      ),
    );
  }

  return ok(deepFreeze({ ...accepted.value, payload: deepFreeze(accepted.value.payload) }));
}

function createStore(db: Sqlite.Database): SqliteStepOutputStore {
  let depth = 0;

  const selectByKey = db.prepare("SELECT * FROM step_outputs WHERE run_id = ? AND step_id = ?");
  const insertOutput = db.prepare(
    `INSERT INTO step_outputs
       (run_id, step_id, kind, input_hash, output_hash, schema_version, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  /**
   * One unit of work with the write lock taken before the body reads: a write is
   * deduplicated by a read and then inserted, and two writers must not both see
   * "not there yet". Manual nesting, as in the other two stores, so a nested
   * call joins the outer unit instead of opening a second one.
   */
  function atomically<T>(body: () => Result<T, AppError>): Result<T, AppError> {
    if (depth > 0) {
      return body();
    }

    db.exec("BEGIN IMMEDIATE");
    depth += 1;
    try {
      const outcome = body();
      db.exec(outcome.ok ? "COMMIT" : "ROLLBACK");

      return outcome;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      depth -= 1;
    }
  }

  /** The schema's own refusals are conflicts, never bugs to be retried. */
  function writeFailure(action: string, error: unknown): AppError {
    const reason = error instanceof Error ? error.message : String(error);
    const code =
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";

    if (code.startsWith("SQLITE_BUSY")) {
      return appError("E_STORE_BUSY", `${action} waited too long for the write lock`, { action, reason });
    }
    if (code.startsWith("SQLITE_CONSTRAINT")) {
      return appError("E_STORE_CONFLICT", `${action} was refused by the schema: ${reason}`, {
        action,
        reason,
      });
    }

    return appError("E_INTERNAL", `${action} failed: ${reason}`, { action });
  }

  function putLocked(draft: StepOutputDraft): Result<StepOutput, AppError> {
    const accepted = acceptOutput(draft, sha256Hex);
    if (!accepted.ok) {
      return accepted;
    }

    const held = selectByKey.get(accepted.value.runId, accepted.value.stepId) as
      | StepOutputRow
      | undefined;
    if (held !== undefined) {
      // Same content is a replay: answer with what is stored, including the time
      // it was first written. Different content under one key is a contradiction.
      if (held.output_hash === accepted.value.outputHash) {
        return readRow(held);
      }

      return err(
        outputKeyTaken(
          { runId: held.run_id, stepId: held.step_id, outputHash: held.output_hash },
          accepted.value,
        ),
      );
    }

    // Canonical, so the bytes in the column are the bytes the digest covers.
    const payload = canonicalJson(accepted.value.payload);
    if (!payload.ok) {
      return payload;
    }

    insertOutput.run(
      accepted.value.runId,
      accepted.value.stepId,
      accepted.value.kind,
      accepted.value.inputHash,
      accepted.value.outputHash,
      accepted.value.schemaVersion,
      payload.value,
      accepted.value.createdAt,
    );

    return ok(deepFreeze({ ...accepted.value, payload: deepFreeze(accepted.value.payload) }));
  }

  function put(draft: StepOutputDraft): Result<StepOutput, AppError> {
    try {
      return atomically(() => putLocked(draft));
    } catch (error) {
      return err(writeFailure(`storing the output of ${draft.stepId}`, error));
    }
  }

  function get(runId: string, stepId: string): Result<StepOutput, AppError> {
    const row = selectByKey.get(runId, stepId) as StepOutputRow | undefined;

    return row === undefined ? err(missingOutput(runId, stepId)) : readRow(row);
  }

  function transaction<T>(work: () => Result<T, AppError>): Result<T, AppError> {
    if (depth > 0) {
      return work();
    }

    db.exec("BEGIN IMMEDIATE");
    depth += 1;
    try {
      const outcome = work();
      db.exec(outcome.ok ? "COMMIT" : "ROLLBACK");

      return outcome;
    } catch (error) {
      db.exec("ROLLBACK");

      return err(writeFailure("transaction body threw", error));
    } finally {
      depth -= 1;
    }
  }

  return {
    put,
    get,
    transaction,
    close: () => {
      db.close();
    },
    journalMode: () => readPragmas(db).journalMode,
    busyTimeout: () => readPragmas(db).busyTimeoutMs,
  };
}

/**
 * Opens a database, brings it up to this build's schema, and hands back the
 * store. A database from a newer build, or one whose applied migrations have
 * been edited, is refused rather than opened.
 */
export function openSqliteStepOutputStore(
  path: string,
  options: OpenDatabaseOptions = {},
): Result<SqliteStepOutputStore, AppError> {
  const opened = openDatabase(path, options);
  if (!opened.ok) {
    return opened;
  }

  const db = opened.value;
  const migrated = migrateOn(db, path);
  if (!migrated.ok) {
    db.close();

    return migrated;
  }

  return ok(createStore(db));
}
