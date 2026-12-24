import { canonicalJson } from "./canonical-json.js";
import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import { STEP_KINDS } from "./run.js";
import type { StepKind } from "./run.js";

/**
 * The payload shape this build writes and reads. A stored row keeps the version
 * it was written with, and `currentPayload` is the only thing allowed to decide
 * that a newer one cannot be read — a store that quietly parsed every payload as
 * the current shape would turn a version bump into silent misinterpretation.
 *
 * 2 since S3: a synthesize payload is **claims and the block manifest**, not
 * sections of prose. A version-1 row is refused rather than upgraded in place —
 * it has no claims to gate, and reading prose as if it were claims would mean
 * judging a shape nobody wrote (ADR-0021).
 */
export const STEP_OUTPUT_SCHEMA_VERSION = 2;

/**
 * Two mebibytes. The side table exists so the event log stays small; a payload
 * over this cap belongs in a blob store with a reference in it, not here.
 */
export const MAX_STEP_OUTPUT_BYTES = 2 * 1024 * 1024;

/** What a caller hands the store. The digest is computed, never supplied. */
export interface StepOutputDraft {
  readonly runId: string;
  readonly stepId: string;
  readonly kind: StepKind;
  /** The digest of what the step was given, so "same input, same output" is checkable. */
  readonly inputHash: string;
  readonly schemaVersion: number;
  /** Any JSON value; the store treats it as opaque and never reads into it. */
  readonly payload: unknown;
  readonly createdAt: number;
}

/**
 * What is stored: the draft plus the digest of its content. `outputHash` is the
 * joint with the event log — the `step.ended` event carries the same digest, so
 * "the step produced something" and "here is what it produced" can be checked
 * against each other instead of assumed.
 */
export interface StepOutput extends StepOutputDraft {
  readonly outputHash: string;
}

/**
 * Validates one output and stamps its digest.
 *
 * The digest covers the content and only the content — kind, input hash, schema
 * version, payload — so the same output written twice is the same digest, while
 * a different payload under the same `(runId, stepId)` is a different digest and
 * therefore a conflict rather than an overwrite.
 */
export function acceptOutput(
  draft: StepOutputDraft,
  hash: (text: string) => string,
): Result<StepOutput, AppError> {
  const refusal = checkOutput(draft);
  if (refusal !== null) {
    return err(refusal);
  }

  const payload = canonicalJson(draft.payload);
  if (!payload.ok) {
    return payload;
  }

  const bytes = utf8ByteLength(payload.value);
  if (bytes > MAX_STEP_OUTPUT_BYTES) {
    return err(
      appError(
        "E_INPUT_INVALID_VALUE",
        `step ${draft.stepId} output is ${String(bytes)} bytes, over the ${String(MAX_STEP_OUTPUT_BYTES)}-byte cap`,
        { stepId: draft.stepId, bytes: String(bytes), cap: String(MAX_STEP_OUTPUT_BYTES) },
      ),
    );
  }

  const content = canonicalJson({
    inputHash: draft.inputHash,
    kind: draft.kind,
    payload: draft.payload,
    schemaVersion: draft.schemaVersion,
  });
  if (!content.ok) {
    return content;
  }

  return ok({
    runId: draft.runId,
    stepId: draft.stepId,
    kind: draft.kind,
    inputHash: draft.inputHash,
    schemaVersion: draft.schemaVersion,
    payload: draft.payload,
    createdAt: draft.createdAt,
    outputHash: hash(content.value),
  });
}

/** The payload, if and only if this build knows its shape. */
export function currentPayload(output: StepOutput): Result<unknown, AppError> {
  if (output.schemaVersion !== STEP_OUTPUT_SCHEMA_VERSION) {
    return err(
      appError(
        "E_STORE_SCHEMA_TOO_NEW",
        `step ${output.stepId} output is schema ${String(output.schemaVersion)}, this build reads ${String(STEP_OUTPUT_SCHEMA_VERSION)}`,
        {
          stepId: output.stepId,
          schemaVersion: String(output.schemaVersion),
          knownVersion: String(STEP_OUTPUT_SCHEMA_VERSION),
        },
      ),
    );
  }

  return ok(output.payload);
}

export function isStepKind(value: unknown): value is StepKind {
  return typeof value === "string" && (STEP_KINDS as readonly string[]).includes(value);
}

/**
 * One step produces one thing. A second write under the same key is a replay
 * when the digest matches, and this error when it does not — spelled once, here,
 * because it is a fact about steps rather than an adapter's opinion. Takes the
 * three facts rather than a whole output so an adapter holding only a row can
 * still say it.
 */
export function outputKeyTaken(
  held: Pick<StepOutput, "runId" | "stepId" | "outputHash">,
  offered: Pick<StepOutput, "runId" | "stepId" | "outputHash">,
): AppError {
  return appError(
    "E_STORE_CONFLICT",
    `step ${held.stepId} of ${held.runId} already produced ${held.outputHash}, refusing to overwrite it with ${offered.outputHash}`,
    {
      runId: held.runId,
      stepId: held.stepId,
      held: held.outputHash,
      offered: offered.outputHash,
    },
  );
}

function checkOutput(draft: StepOutputDraft): AppError | null {
  if (typeof draft.runId !== "string" || draft.runId === "") {
    return invalid("runId", draft.runId);
  }
  if (typeof draft.stepId !== "string" || draft.stepId === "") {
    return invalid("stepId", draft.stepId);
  }
  if (!isStepKind(draft.kind)) {
    return invalid("kind", draft.kind);
  }
  if (typeof draft.inputHash !== "string" || draft.inputHash === "") {
    return invalid("inputHash", draft.inputHash);
  }
  if (!Number.isInteger(draft.schemaVersion) || draft.schemaVersion < 1) {
    return invalid("schemaVersion", draft.schemaVersion);
  }
  if (!Number.isInteger(draft.createdAt) || draft.createdAt < 0) {
    return invalid("createdAt", draft.createdAt);
  }

  return null;
}

function invalid(field: string, value: unknown): AppError {
  return appError("E_INPUT_INVALID_VALUE", `step output has no valid ${field}`, {
    field,
    value: String(value),
  });
}

/**
 * UTF-8 length without a Buffer, so the cap is measured where the column is
 * written rather than in whatever the caller's string length happens to be.
 */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }

  return bytes;
}
