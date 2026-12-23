import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import { acceptOutput, outputKeyTaken } from "../../domain/step-output.js";
import type { StepOutput, StepOutputDraft } from "../../domain/step-output.js";
import type { StepOutputStore } from "../../ports/step-output-store.js";

import { sha256Hex } from "../ids/hash.js";
import { deepFreeze } from "../shared/deep-freeze.js";

/** The unique key the store enforces, spelled as one string so a map can hold it. */
function keyOf(runId: string, stepId: string): string {
  return `${runId}\u0000${stepId}`;
}

function missingOutput(runId: string, stepId: string): AppError {
  return appError("E_STORE_NOT_FOUND", `step ${stepId} of ${runId} has no stored output`, {
    runId,
    stepId,
  });
}

/**
 * The reference adapter: the contract in `ports/step-output-store.ts`, kept in
 * process memory. It is what every other adapter is measured against, so the
 * rules come from `domain/step-output.ts` — this file only decides where the
 * bytes live.
 *
 * Not durable and not shared across processes; restart behaviour belongs to the
 * SQLite adapter.
 */
export function createMemoryStepOutputStore(): StepOutputStore {
  let outputs = new Map<string, StepOutput>();

  function put(draft: StepOutputDraft): Result<StepOutput, AppError> {
    const accepted = acceptOutput(draft, sha256Hex);
    if (!accepted.ok) {
      return accepted;
    }

    const key = keyOf(accepted.value.runId, accepted.value.stepId);
    const held = outputs.get(key);
    if (held !== undefined) {
      // Same content is a replay — the step ran again and computed what it
      // computed before. Different content under one key is a contradiction.
      return held.outputHash === accepted.value.outputHash
        ? ok(held)
        : err(outputKeyTaken(held, accepted.value));
    }

    const stored = deepFreeze({
      ...accepted.value,
      payload: deepFreeze(accepted.value.payload),
    });
    outputs.set(key, stored);

    return ok(stored);
  }

  function get(runId: string, stepId: string): Result<StepOutput, AppError> {
    const held = outputs.get(keyOf(runId, stepId));

    return held === undefined ? err(missingOutput(runId, stepId)) : ok(held);
  }

  function transaction<T>(work: () => Result<T, AppError>): Result<T, AppError> {
    const saved = new Map(outputs);

    let outcome: Result<T, AppError>;
    try {
      outcome = work();
    } catch {
      outputs = saved;

      return err(appError("E_INTERNAL", "transaction body threw"));
    }

    if (!outcome.ok) {
      outputs = saved;
    }

    return outcome;
  }

  return { put, get, transaction };
}
