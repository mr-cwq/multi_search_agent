import { AppError, appError } from "../../domain/errors.js";
import { projectEvent } from "../../domain/run-event.js";
import type { RunEvent, RunEventDraft, RunSnapshot } from "../../domain/run-event.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { Run } from "../../domain/run.js";
import type { RunStore } from "../../application/run-store.js";

import { deepFreeze } from "./deep-freeze.js";

interface RunState {
  /** Frozen: what `getRun` hands out. */
  snapshot: RunSnapshot;
  /** Frozen events, in `seq` order. */
  events: RunEvent[];
  /** `eventId` -> the event that key produced, for idempotent replays. */
  seen: Map<string, RunEvent>;
}

/** Derived rather than random, so a rebuilt log (SQLite replay) has the same key. */
function creationEventId(runId: string): string {
  return `${runId}:run.created`;
}

/**
 * Structural equality on plain data, used only to tell "the same draft again"
 * apart from "a different draft reusing an event id".
 */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }

    return left.every((item, index) => sameValue(item, right[index]));
  }

  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }

  const leftEntries = Object.entries(left as Record<string, unknown>);
  const rightEntries = Object.entries(right as Record<string, unknown>);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }

  return leftEntries.every(([key, value]) => sameValue(value, (right as Record<string, unknown>)[key]));
}

/** The creation event is the run's first fact; without it there is no run. */
function missingRun(runId: string): AppError {
  return appError("E_STORE_NOT_FOUND", `run ${runId} has no events`, { runId });
}

function cloneState(state: Map<string, RunState>): Map<string, RunState> {
  return new Map(
    [...state].map(([runId, run]) => [
      runId,
      { snapshot: run.snapshot, events: [...run.events], seen: new Map(run.seen) },
    ]),
  );
}

/**
 * The reference adapter: the contract in `application/run-store.ts`, kept in
 * process memory. It is the adapter every other adapter is measured against, so
 * its validation is deliberately the shared one — `projectEvent` decides what a
 * log means, and this file only decides where the bytes live.
 *
 * Not durable and not shared across processes; SLA and restart behaviour belong
 * to the SQLite adapter.
 */
export function createMemoryRunStore(): RunStore {
  let runs = new Map<string, RunState>();

  function createRun(run: Run): Result<RunSnapshot, AppError> {
    if (runs.has(run.id)) {
      return err(
        appError("E_STORE_CONFLICT", `run ${run.id} already exists`, { runId: run.id }),
      );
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

    const snapshot = deepFreeze(projected.value);
    runs.set(run.id, { snapshot, events: [event], seen: new Map([[event.eventId, event]]) });

    return ok(snapshot);
  }

  function appendEvent(runId: string, draft: RunEventDraft): Result<RunEvent, AppError> {
    const state = runs.get(runId);
    if (state === undefined) {
      return err(missingRun(runId));
    }

    const replay = state.seen.get(draft.eventId);
    if (replay !== undefined) {
      return sameValue(replay.payload, draft.payload)
        ? ok(replay)
        : err(
            appError(
              "E_STORE_CONFLICT",
              `event ${draft.eventId} was already appended to ${runId} with a different payload`,
              { runId, eventId: draft.eventId },
            ),
          );
    }

    // The caller's objects stay theirs: copy first, then freeze the copy.
    const event = deepFreeze<RunEvent>({
      runId,
      seq: state.snapshot.lastSeq + 1,
      eventId: draft.eventId,
      at: draft.at,
      payload: structuredClone(draft.payload),
    });

    const projected = projectEvent(state.snapshot, event);
    if (!projected.ok) {
      return projected;
    }

    state.events.push(event);
    state.seen.set(event.eventId, event);
    state.snapshot = deepFreeze(projected.value);

    return ok(event);
  }

  function getRun(runId: string): Result<RunSnapshot, AppError> {
    const state = runs.get(runId);

    return state === undefined
      ? err(missingRun(runId))
      : ok(state.snapshot);
  }

  function listEvents(runId: string): Result<readonly RunEvent[], AppError> {
    const state = runs.get(runId);

    return state === undefined
      ? err(missingRun(runId))
      : ok(deepFreeze([...state.events]));
  }

  function transaction<T>(work: () => Result<T, AppError>): Result<T, AppError> {
    const saved = cloneState(runs);

    let outcome: Result<T, AppError>;
    try {
      outcome = work();
    } catch (error) {
      runs = saved;

      return err(new AppError("E_INTERNAL", "transaction body threw", { cause: error }));
    }

    if (!outcome.ok) {
      runs = saved;
    }

    return outcome;
  }

  return { createRun, appendEvent, getRun, listEvents, transaction };
}
