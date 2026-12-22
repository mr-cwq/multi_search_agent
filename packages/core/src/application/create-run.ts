import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { err } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { Run } from "../domain/run.js";
import type { RunSnapshot } from "../domain/run-event.js";

import type { RunStore } from "../ports/run-store.js";

/** `maxRounds` is capped at 5 by the `Run` contract; this is the default depth. */
export const DEFAULT_MAX_ROUNDS = 3;

export interface CreateRunDeps {
  readonly store: RunStore;
  /** Injected so a test can pin the timestamp instead of racing the clock. */
  readonly now: () => number;
  /** Injected so a test can name the run instead of matching a random id. */
  readonly newRunId: () => string;
}

export interface CreateRunInput {
  readonly question: string;
  readonly budgetUsd: number;
  readonly maxRounds?: number;
}

function invalid(field: string, message: string): AppError {
  return appError("E_INPUT_INVALID_VALUE", message, { field });
}

/**
 * The one way a run comes into existence: validate the ask, mint an id, write
 * the creation event through the store. It returns the run's first snapshot, so
 * a caller never has to re-read what it just wrote.
 */
export function createRun(deps: CreateRunDeps, input: CreateRunInput): Result<RunSnapshot, AppError> {
  const question = input.question.trim();
  if (question.length === 0) {
    return err(invalid("question", "a run needs a question, and an empty one cannot be researched"));
  }

  const maxRounds = input.maxRounds ?? DEFAULT_MAX_ROUNDS;
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 5) {
    return err(invalid("maxRounds", `maxRounds must be a whole number from 1 to 5, not ${String(maxRounds)}`));
  }

  if (!Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0) {
    return err(invalid("budgetUsd", `budgetUsd must be a positive amount, not ${String(input.budgetUsd)}`));
  }

  const run: Run = {
    id: deps.newRunId(),
    question,
    status: "queued",
    createdAt: deps.now(),
    constraints: { maxRounds, budgetUsd: input.budgetUsd },
  };

  return deps.store.createRun(run);
}
