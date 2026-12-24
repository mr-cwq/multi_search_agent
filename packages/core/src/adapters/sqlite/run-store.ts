import type Sqlite from "better-sqlite3";

import { AppError, appError } from "../../domain/errors.js";
import { projectEvent } from "../../domain/run-event.js";
import type { RunEvent, RunEventDraft, RunEventPayload, RunSnapshot } from "../../domain/run-event.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { Run, Step } from "../../domain/run.js";
import type { RunStatus, StepStatus } from "../../domain/status.js";
import type { RunStore } from "../../ports/run-store.js";

import { parseRunEventPayload } from "../../contracts/run-event.js";

import { creationEventId } from "../shared/creation-event-id.js";
import { deepFreeze } from "../shared/deep-freeze.js";
import { sameValue } from "../shared/same-value.js";
import { openDatabase, readPragmas } from "./database.js";
import type { OpenDatabaseOptions } from "./database.js";
import { migrateOn } from "./migrations.js";

interface RunRow {
  readonly id: string;
  readonly question: string;
  readonly status: string;
  readonly created_at: number;
  readonly max_rounds: number;
  readonly budget_usd: number;
  readonly metrics_reported: number;
  readonly last_seq: number;
}

interface StepRow {
  readonly id: string;
  readonly kind: string;
  readonly input_hash: string;
  readonly status: string;
  readonly attempts: number;
  readonly created_at: number;
}

interface EventRow {
  readonly seq: number;
  readonly event_id: string;
  readonly at: number;
  readonly payload: string;
}

/** The port, plus what only a durable store can answer: how and when to close it. */
export interface SqliteRunStore extends RunStore {
  close(): void;
  /** `"wal"` in normal operation; asserted by the adapter's tests. */
  journalMode(): string;
  busyTimeout(): number;
}

function missingRun(runId: string): AppError {
  return appError("E_STORE_NOT_FOUND", `run ${runId} has no events`, { runId });
}

function conflictAt(runId: string, eventId: string, message: string): AppError {
  return appError("E_STORE_CONFLICT", message, { runId, eventId });
}

function toStep(row: StepRow): Step {
  return {
    id: row.id,
    runId: "",
    kind: row.kind as Step["kind"],
    inputHash: row.input_hash,
    status: row.status as StepStatus,
    attempts: row.attempts,
    createdAt: row.created_at,
  };
}

function snapshotOf(row: RunRow, steps: readonly Step[]): RunSnapshot {
  const run: Run = {
    id: row.id,
    question: row.question,
    status: row.status as RunStatus,
    createdAt: row.created_at,
    constraints: { maxRounds: row.max_rounds, budgetUsd: row.budget_usd },
  };

  return { run, steps, metricsReported: row.metrics_reported === 1, lastSeq: row.last_seq };
}

/**
 * Read back through the contract, but never refuse to show a row: a log written
 * by a newer build still says when something happened, and hiding the whole run
 * because one payload is unrecognised would be worse than showing it verbatim.
 * The projection is where an unreadable payload is refused, not the reader.
 */
function toEvent(runId: string, row: EventRow): RunEvent {
  const raw: unknown = JSON.parse(row.payload);
  const parsed = parseRunEventPayload(raw);

  return {
    runId,
    seq: row.seq,
    eventId: row.event_id,
    at: row.at,
    payload: parsed.ok ? parsed.value : (raw as RunEventPayload),
  };
}

/**
 * The durable adapter: same contract as the memory store, same projection
 * (`projectEvent`) deciding what the log means, different place for the bytes.
 *
 * Writes are event-first: the event row, the run row's `status`/`last_seq`, and
 * the step rows move in one transaction, so the materialised state can only ever
 * be the projection of a complete log. The materialised rows are a cache of that
 * projection — if they were ever deleted, the log would still rebuild them.
 */
function createStore(db: Sqlite.Database): SqliteRunStore {
  let depth = 0;

  const selectRun = db.prepare("SELECT * FROM runs WHERE id = ?");
  const selectSteps = db.prepare("SELECT * FROM steps WHERE run_id = ? ORDER BY rowid");
  const selectEvents = db.prepare(
    "SELECT seq, event_id, at, payload FROM run_events WHERE run_id = ? ORDER BY seq",
  );
  const selectEvent = db.prepare(
    "SELECT seq, event_id, at, payload FROM run_events WHERE run_id = ? AND event_id = ?",
  );
  // `rowid` breaks a tie on `created_at` the same way the memory adapter breaks it
  // on insertion order, so the two adapters answer a tie identically.
  const selectRecentRuns = db.prepare("SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?");
  const insertRun = db.prepare(
    `INSERT INTO runs (id, question, status, created_at, max_rounds, budget_usd, last_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertEvent = db.prepare(
    `INSERT INTO run_events (run_id, seq, event_id, at, payload) VALUES (?, ?, ?, ?, ?)`,
  );
  const insertStep = db.prepare(
    `INSERT INTO steps (run_id, id, kind, input_hash, status, attempts, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateRunStatus = db.prepare("UPDATE runs SET status = ?, last_seq = ? WHERE id = ?");
  const updateRunSeq = db.prepare("UPDATE runs SET last_seq = ? WHERE id = ?");
  const updateRunLedger = db.prepare(
    "UPDATE runs SET metrics_reported = 1, last_seq = ? WHERE id = ?",
  );
  const updateStepStatus = db.prepare(
    "UPDATE steps SET status = ?, attempts = ? WHERE run_id = ? AND id = ?",
  );

  /**
   * One unit of work, with the write lock taken *before* the body reads. That
   * ordering is the whole point: `lastSeq` is computed from what is committed,
   * so a second writer must wait (via `busy_timeout`) rather than compute the
   * same next `seq` and collide on the primary key.
   *
   * Manually managed rather than `db.transaction`, because the port exposes
   * `transaction(work)` as explicit API and because a nested call must join the
   * outer unit instead of failing to open a second one.
   */
  function atomically<T>(body: () => T): T {
    if (depth > 0) {
      return body();
    }

    db.exec("BEGIN IMMEDIATE");
    depth += 1;
    try {
      const value = body();
      db.exec("COMMIT");

      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      depth -= 1;
    }
  }

  function writeFailure(action: string, error: unknown): AppError {
    const reason = error instanceof Error ? error.message : String(error);
    // Backpressure, not a bug: another writer held the lock past `busy_timeout`.
    // Reported as a retryable code so a caller backs off instead of alerting.
    const code =
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";

    return code.startsWith("SQLITE_BUSY")
      ? appError("E_STORE_BUSY", `${action} waited too long for the write lock`, { action, reason })
      : appError("E_INTERNAL", `${action} failed: ${reason}`, { action });
  }

  function readSnapshot(runId: string): Result<RunSnapshot, AppError> {
    const row = selectRun.get(runId) as RunRow | undefined;
    if (row === undefined) {
      return err(missingRun(runId));
    }

    const steps = (selectSteps.all(runId) as StepRow[]).map((stepRow) => ({
      ...toStep(stepRow),
      runId,
    }));

    return ok(deepFreeze(snapshotOf(row, steps)));
  }

  /**
   * A materialised write must touch exactly the row its event names. Zero rows
   * means the event and the cache disagreed — the one situation that would make
   * `getRun` answer something the log never said — so it is thrown and the
   * surrounding unit rolls the event back too.
   */
  function requireOneRow(result: Sqlite.RunResult, entity: string, id: string): void {
    if (result.changes !== 1) {
      throw new Error(`event did not materialise: ${entity} ${id} matched ${String(result.changes)} rows`);
    }
  }

  function materialise(event: RunEvent): void {
    const { payload } = event;

    switch (payload.type) {
      case "run.created": {
        insertRun.run(
          payload.run.id,
          payload.run.question,
          payload.run.status,
          payload.run.createdAt,
          payload.run.constraints.maxRounds,
          payload.run.constraints.budgetUsd,
          event.seq,
        );

        return;
      }

      case "run.status": {
        requireOneRow(updateRunStatus.run(payload.status, event.seq, event.runId), "run", event.runId);

        return;
      }

      case "step.created": {
        insertStep.run(
          event.runId,
          payload.step.id,
          payload.step.kind,
          payload.step.inputHash,
          payload.step.status,
          payload.step.attempts,
          payload.step.createdAt,
        );
        requireOneRow(updateRunSeq.run(event.seq, event.runId), "run", event.runId);

        return;
      }

      case "step.status": {
        requireOneRow(
          updateStepStatus.run(payload.status, payload.attempts, event.runId, payload.stepId),
          "step",
          payload.stepId,
        );
        requireOneRow(updateRunSeq.run(event.seq, event.runId), "run", event.runId);

        return;
      }

      case "step.ended": {
        // The end moves the step exactly as a `step.status` would, and the cost
        // it carries stays in the event: the row has nowhere to put it and does
        // not need one, because a total is a fold over the log.
        requireOneRow(
          updateStepStatus.run(payload.outcome, payload.attempts, event.runId, payload.stepId),
          "step",
          payload.stepId,
        );
        requireOneRow(updateRunSeq.run(event.seq, event.runId), "run", event.runId);

        return;
      }

      case "step.retried": {
        // Back to pending, on the attempt the step is about to run: the retry
        // event is the only thing that may rewind a step (ADR-0007).
        requireOneRow(
          updateStepStatus.run("pending", payload.attempt, event.runId, payload.stepId),
          "step",
          payload.stepId,
        );
        requireOneRow(updateRunSeq.run(event.seq, event.runId), "run", event.runId);

        return;
      }

      case "step.reopened": {
        // Back to pending for the same reason a retry is, from a different
        // premise: the attempt did not fail, its product went missing (ADR-0017).
        requireOneRow(
          updateStepStatus.run("pending", payload.attempt, event.runId, payload.stepId),
          "step",
          payload.stepId,
        );
        requireOneRow(updateRunSeq.run(event.seq, event.runId), "run", event.runId);

        return;
      }

      case "run.degraded":
      case "run.heartbeat": {
        // Facts about the run that move nothing but the log's own cursor.
        requireOneRow(updateRunSeq.run(event.seq, event.runId), "run", event.runId);

        return;
      }

      case "run.metrics": {
        // The numbers stay in the event — a total is a fold over the log — and the
        // row keeps only the marker the fold needs to refuse a second ledger.
        requireOneRow(
          updateRunLedger.run(event.seq, event.runId),
          "run",
          event.runId,
        );

        return;
      }

      default: {
        // Every payload type moves the run's `last_seq` at the very least, so a
        // new event type that forgets to materialise cannot compile.
        const unhandled: never = payload;

        throw new Error(`event ${JSON.stringify(unhandled)} has no materialisation`);
      }
    }
  }

  function createRunLocked(run: Run): Result<RunSnapshot, AppError> {
    const existing = selectRun.get(run.id) as RunRow | undefined;
    if (existing !== undefined) {
      return err(appError("E_STORE_CONFLICT", `run ${run.id} already exists`, { runId: run.id }));
    }

    if (run.status !== "queued") {
      return err(
        appError("E_INPUT_INVALID_VALUE", `run ${run.id} must be created queued, not ${run.status}`, {
          runId: run.id,
        }),
      );
    }

    const event = deepFreeze<RunEvent>({
      runId: run.id,
      seq: 1,
      eventId: creationEventId(run.id),
      at: run.createdAt,
      payload: { type: "run.created", run: structuredClone(run) },
    });

    const projected = projectEvent(null, event);
    if (!projected.ok) {
      return projected;
    }

    // The run row first: the event's foreign key points at it.
    materialise(event);
    insertEvent.run(run.id, event.seq, event.eventId, event.at, JSON.stringify(event.payload));

    return ok(deepFreeze(projected.value));
  }

  function createRun(run: Run): Result<RunSnapshot, AppError> {
    try {
      return atomically(() => createRunLocked(run));
    } catch (error) {
      return err(writeFailure(`creating run ${run.id}`, error));
    }
  }

  function appendEventLocked(runId: string, draft: RunEventDraft): Result<RunEvent, AppError> {
    const current = readSnapshot(runId);
    if (!current.ok) {
      return current;
    }

    // Idempotency is a lookup, not a retry policy: the stored event is the
    // answer when the key and the body agree, and a conflict when they do not.
    const stored = selectEvent.get(runId, draft.eventId) as EventRow | undefined;
    if (stored !== undefined) {
      const replay = deepFreeze(toEvent(runId, stored));

      return sameValue(replay.payload, draft.payload)
        ? ok(replay)
        : err(
            conflictAt(
              runId,
              draft.eventId,
              `event ${draft.eventId} was already appended to ${runId} with a different payload`,
            ),
          );
    }

    const event = deepFreeze<RunEvent>({
      runId,
      seq: current.value.lastSeq + 1,
      eventId: draft.eventId,
      at: draft.at,
      payload: structuredClone(draft.payload),
    });

    const projected = projectEvent(current.value, event);
    if (!projected.ok) {
      return projected;
    }

    insertEvent.run(runId, event.seq, event.eventId, event.at, JSON.stringify(event.payload));
    materialise(event);

    return ok(event);
  }

  function appendEvent(runId: string, draft: RunEventDraft): Result<RunEvent, AppError> {
    try {
      return atomically(() => appendEventLocked(runId, draft));
    } catch (error) {
      return err(writeFailure(`appending ${draft.eventId} to run ${runId}`, error));
    }
  }

  function getRun(runId: string): Result<RunSnapshot, AppError> {
    return readSnapshot(runId);
  }

  function listEvents(runId: string): Result<readonly RunEvent[], AppError> {
    const row = selectRun.get(runId) as RunRow | undefined;
    if (row === undefined) {
      return err(missingRun(runId));
    }

    const events = (selectEvents.all(runId) as EventRow[]).map((eventRow) => toEvent(runId, eventRow));

    return ok(deepFreeze(events));
  }

  function listRuns(limit: number): Result<readonly RunSnapshot[], AppError> {
    if (!Number.isInteger(limit) || limit < 1) {
      return err(
        appError("E_INPUT_INVALID_VALUE", `a run list wants a whole number from 1, got ${String(limit)}`, {
          limit: String(limit),
        }),
      );
    }

    const rows = selectRecentRuns.all(limit) as RunRow[];
    const snapshots = rows.map((row) => {
      const steps = (selectSteps.all(row.id) as StepRow[]).map((stepRow) => ({
        ...toStep(stepRow),
        runId: row.id,
      }));

      return snapshotOf(row, steps);
    });

    return ok(deepFreeze(snapshots));
  }

  function transaction<T>(work: () => Result<T, AppError>): Result<T, AppError> {
    if (depth > 0) {
      // Already inside a unit: the caller owns the boundary, so this joins it
      // rather than pretending to be able to roll back on its own.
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

      return err(new AppError("E_INTERNAL", "transaction body threw", { cause: error }));
    } finally {
      depth -= 1;
    }
  }

  return {
    createRun,
    appendEvent,
    getRun,
    listEvents,
    listRuns,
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
 * been edited, is refused rather than opened: reading it would be answering
 * questions about a schema this code does not know.
 */
export function openSqliteRunStore(
  path: string,
  options: OpenDatabaseOptions = {},
): Result<SqliteRunStore, AppError> {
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



