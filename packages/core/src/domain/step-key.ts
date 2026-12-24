import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { canonicalJson } from "./canonical-json.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import { STEP_KINDS } from "./run.js";
import type { StepKind } from "./run.js";

/**
 * A Step's name and a Step's identity, decided in the domain because both are
 * facts about steps rather than about any store or scheduler.
 *
 * **The id says which step; the hash says what it was given.** The id is readable
 * (`retrieve-r2`) so a log can be skimmed and an operator can say "the second
 * round" without decoding hex. The hash is the Merkle link: the step's kind, the
 * round, the digest of whatever upstream output it was derived from, its queries
 * and its static parameters, all hashed together. Two rounds over the same plan
 * are therefore two steps, and a round re-run after its plan changed is a third
 * one rather than a silent match against the old output.
 *
 * That is what makes "resume does not re-spend" true: a finished step is only
 * short-circuited when its `inputHash` is the same one this call would have
 * written (see `Resume` in the glossary).
 */

/** `plan` and `synthesize` happen once; a round-scoped step carries its round. */
export function stepIdOf(kind: StepKind, round: number | null): Result<string, AppError> {
  if (!(STEP_KINDS as readonly string[]).includes(kind)) {
    return err(appError("E_INPUT_INVALID_VALUE", `unknown step kind ${String(kind)}`, { kind: String(kind) }));
  }

  if (round === null) {
    return ok(kind);
  }

  if (!Number.isInteger(round) || round < 1) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `a round is a whole number from 1, got ${String(round)}`, {
        round: String(round),
      }),
    );
  }

  return ok(`${kind}-r${String(round)}`);
}

export interface StepInputParts {
  readonly kind: StepKind;
  readonly round: number | null;
  /** The digest of the output this step was derived from; `null` for the first step. */
  readonly upstreamHash: string | null;
  /** Anything else that changes the result: a query list, a policy, a chunk size. */
  readonly params?: unknown;
}

/**
 * The digest of everything a step was given. `params` is opaque JSON, so a
 * scheduler that adds a knob to a step must add it here too or two different runs
 * will look alike — the one place this design asks for discipline instead of
 * enforcing it.
 */
export function inputHashOf(parts: StepInputParts, hash: (text: string) => string): Result<string, AppError> {
  const encoded = canonicalJson({
    kind: parts.kind,
    round: parts.round,
    upstreamHash: parts.upstreamHash,
    params: parts.params ?? null,
  });

  if (!encoded.ok) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `a step's params are not JSON, so it has no identity`, {
        reason: "params_not_json",
        kind: parts.kind,
      }),
    );
  }

  return ok(hash(encoded.value));
}

/** Deterministic event ids: replaying a step must not append a second copy of its facts. */
export function stepCreatedEventId(runId: string, stepId: string): string {
  return `${runId}:${stepId}:created`;
}

export function stepRunningEventId(runId: string, stepId: string, attempt: number): string {
  return `${runId}:${stepId}:running:${String(attempt)}`;
}

export function stepEndedEventId(runId: string, stepId: string, attempt: number): string {
  return `${runId}:${stepId}:ended:${String(attempt)}`;
}

export function stepRetriedEventId(runId: string, stepId: string, attempt: number): string {
  return `${runId}:${stepId}:retried:${String(attempt)}`;
}

/** Keyed by the attempt about to run, so reopening the same step twice cannot reuse an id. */
export function stepReopenedEventId(runId: string, stepId: string, attempt: number): string {
  return `${runId}:${stepId}:reopened:${String(attempt)}`;
}
