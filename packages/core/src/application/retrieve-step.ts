import { appError } from "../domain/errors.js";
import type { AppError, AppErrorCode } from "../domain/errors.js";
import type { Document, Evidence } from "../domain/evidence.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { Step } from "../domain/run.js";
import type { StepOutcome } from "../domain/run-event.js";
import { STEP_OUTPUT_SCHEMA_VERSION } from "../domain/step-output.js";
import {
  inputHashOf,
  stepCreatedEventId,
  stepEndedEventId,
  stepIdOf,
  stepRunningEventId,
} from "../domain/step-key.js";
import type { Clock } from "../ports/clock.js";
import type { RunStore } from "../ports/run-store.js";
import type { StepOutputStore } from "../ports/step-output-store.js";
import { retryAfterOf } from "../domain/retry-after.js";
import { retrieve } from "./retrieve.js";
import type { RetrieveDeps, Retrieval, RetrievalSkip } from "./retrieve.js";

/**
 * One retrieval round, as the Step a resumed run can honour (ADR-0006).
 *
 * The shape of a step, in order, because the order is the guarantee:
 *
 * 1. `step.created` — what this round is, and the digest of what it was given.
 * 2. `step.status{running}` — a step may not jump from pending to a terminal
 *    state, so a crash leaves `running` behind rather than a lie.
 * 3. the work — `retrieve`, with the caller's queries and cancellation.
 * 4. **the artifact, then the event** — the output is written to the side table
 *    first and only then does `step.ended` carry its digest. A crash between the
 *    two leaves an output nobody cites (harmless, and the next attempt rewrites it
 *    idempotently); the other order would leave a hash pointing at nothing.
 *
 * Two outcomes that are not failures: a round where every candidate was skipped,
 * or where the source returned no candidate at all, ends `skipped` with the reason
 * in `detail` (ADR-0012). A round that faults ends `failed` with its code, and a
 * cancelled round ends `failed` with `E_CANCELLED`.
 *
 * A finished round at the same input short-circuits: nothing is searched, nothing
 * is stored, and nothing is charged twice. That is the whole reason `inputHash`
 * carries the round number.
 */

export interface RetrieveStepInput {
  readonly runId: string;
  /** Which round this is: 1 for the first. `inputHash` and the step id both carry it. */
  readonly round: number;
  /** The plan's queries. Empty or absent means the retrieval rewrites the question itself. */
  readonly queries?: readonly string[] | undefined;
  /** The digest of the step output this round was derived from — the plan's. */
  readonly upstreamHash: string;
  /** Static parameters that change the result, hashed so a different policy is a different step. */
  readonly params?: unknown;
  readonly signal?: AbortSignal;
}

export interface RetrieveStepDeps {
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly retrieval: RetrieveDeps;
  readonly clock: Clock;
  /** SHA-256 in production; the step's own identity and its output digest both use it. */
  readonly hash: (text: string) => string;
  readonly signal?: AbortSignal;
}

/**
 * The side-table payload: the retrieval with each document's body replaced by its
 * id.
 *
 * The bodies already have a home (the evidence store) and a page of prose is most
 * of a megabyte; the side table caps a payload at 2 MiB and exists to answer "what
 * did this step compute", not to be a second copy of the corpus. Everything a
 * reader needs to re-derive the round — which documents, in what order, which
 * passages, what was skipped and why — is here; the text is one `getDocument`
 * away.
 */
export interface RetrievalRecord {
  readonly question: string;
  readonly queries: readonly string[];
  readonly documents: readonly DocumentRef[];
  readonly evidence: readonly Evidence[];
  readonly skips: readonly RetrievalSkip[];
  readonly fetches: Retrieval["fetches"];
}

export type DocumentRef = Omit<Document, "text">;

function documentRef(document: Document): DocumentRef {
  return {
    id: document.id,
    url: document.url,
    urlHash: document.urlHash,
    htmlHash: document.htmlHash,
    bytes: document.bytes,
    fetchedAt: document.fetchedAt,
  };
}

export interface RetrieveStepOutcome {
  readonly step: Step;
  readonly outcome: StepOutcome;
  /** The failure code, present exactly when the outcome is `failed`. */
  readonly code: AppErrorCode | null;
  readonly outputHash: string | null;
  readonly documentCount: number;
  readonly evidenceCount: number;
  /** Why the round produced nothing, when it produced nothing. */
  readonly detail: string | null;
  /** The passages the round kept — what a corroboration count is taken of. */
  readonly evidence: readonly Evidence[];
  /** True when a finished round at this exact input was already in the log. */
  readonly shortCircuited: boolean;
  /**
   * The wait the source asked for, when this round failed with a `Retry-After`.
   *
   * Carried out of the failure rather than re-read from a header: the round's own
   * log line is a sentence, and the scheduler needs the number the adapter parsed.
   */
  readonly retryAfterMs: number | null;
}

function skipCounts(skips: readonly RetrievalSkip[]): string {
  const counts = new Map<string, number>();
  for (const skip of skips) {
    counts.set(skip.reason, (counts.get(skip.reason) ?? 0) + 1);
  }

  return [...counts]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => `${String(count)} × ${reason}`)
    .join(", ");
}

/**
 * A run-level cancellation and a round-level one are both reasons to stop, so the
 * retrieval watches the union rather than whichever one the caller remembered to
 * pass. One signal is passed through untouched: `AbortSignal.any` of one is a
 * different object with the same meaning, and a caller comparing identity should
 * still recognise its own.
 */
function combineSignals(...signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);

  if (present.length === 1) {
    return present[0];
  }

  return present.length === 0 ? undefined : AbortSignal.any(present);
}

/** What a finished round reported, read back off the artifact it left. */
function countsOf(payload: unknown): {
  documentCount: number;
  evidenceCount: number;
  evidence: readonly Evidence[];
} {
  if (typeof payload !== "object" || payload === null) {
    return { documentCount: 0, evidenceCount: 0, evidence: [] };
  }

  // The artifact was written by this module one call ago and `get` returns what
  // `put` stored, so the cast reads our own record rather than a stranger's JSON.
  const record = payload as Partial<RetrievalRecord>;
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];

  return {
    documentCount: Array.isArray(record.documents) ? record.documents.length : 0,
    evidenceCount: evidence.length,
    evidence,
  };
}

export async function runRetrieveStep(
  input: RetrieveStepInput,
  deps: RetrieveStepDeps,
): Promise<Result<RetrieveStepOutcome, AppError>> {
  const stepId = stepIdOf("retrieve", input.round);
  if (!stepId.ok) {
    return stepId;
  }

  const inputHash = inputHashOf(
    {
      kind: "retrieve",
      round: input.round,
      upstreamHash: input.upstreamHash,
      // The queries are an input, not a label: a round asked different questions
      // is a different round even if everything else is the same.
      params: { queries: input.queries ?? null, params: input.params ?? null },
    },
    deps.hash,
  );
  if (!inputHash.ok) {
    return inputHash;
  }

  const snapshot = deps.runs.getRun(input.runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const existing = snapshot.value.steps.find((step) => step.id === stepId.value);

  if (existing !== undefined) {
    // The same id at a different input is not this round: a finished one is never
    // rewritten, and a waiting one would otherwise answer a question it was not
    // asked — the artifact and the digest would disagree.
    if (existing.inputHash !== inputHash.value) {
      return err(
        appError(
          "E_STORE_CONFLICT",
          `${input.runId} already has ${stepId.value} on a different input; a round is not rewritten`,
          { stepId: stepId.value, reason: "step_input_changed" },
        ),
      );
    }

    if (existing.status === "succeeded" || existing.status === "skipped") {
      const stored = deps.outputs.get(input.runId, stepId.value);
      if (!stored.ok) {
        // The event says the artifact exists; the table says otherwise. Naming it is
        // better than silently re-running a round the ledger believes is finished.
        return err(
          appError(
            "E_STORE_NOT_FOUND",
            `${input.runId} ${stepId.value} ended ${existing.status} but its output is missing`,
            { stepId: stepId.value, reason: "output_missing" },
          ),
        );
      }

      const counts = countsOf(stored.value.payload);

      return ok({
        step: existing,
        outcome: existing.status,
        code: null,
        outputHash: stored.value.outputHash,
        documentCount: counts.documentCount,
        evidenceCount: counts.evidenceCount,
        detail: null,
        evidence: counts.evidence,
        shortCircuited: true,
        // A round that already ended is not waiting on anyone: whatever wait the
        // provider once asked for has long been spent by the fact that it answered.
        retryAfterMs: null,
      });
    }

    // Two statuses are left, and neither is this round's to start. `running` may
    // still have a worker behind it — only the resume path, which knows whether the
    // process that held it is gone, may call that attempt over (ADR-0007). `failed`
    // is an attempt that ended; the next one begins with `step.retried`, which is
    // the retry policy's decision to record, not this step's.
    if (existing.status !== "pending") {
      const inFlight = existing.status === "running";

      return err(
        appError(
          "E_STORE_CONFLICT",
          inFlight
            ? `${input.runId} ${stepId.value} is already running; an attempt is in flight`
            : `${input.runId} ${stepId.value} failed and no retry has been declared for it`,
          { stepId: stepId.value, reason: inFlight ? "step_in_flight" : "step_not_retried" },
        ),
      );
    }
  }

  const now = deps.clock.now();
  // A step the log already carries is waiting for the attempt `step.retried` counted;
  // a step the log has never seen starts at its first.
  const attempts = existing === undefined ? 1 : Math.max(existing.attempts, 1);
  const step: Step = {
    id: stepId.value,
    runId: input.runId,
    kind: "retrieve",
    inputHash: inputHash.value,
    status: "pending",
    attempts,
    createdAt: existing?.createdAt ?? now,
  };

  if (existing === undefined) {
    const created = deps.runs.appendEvent(input.runId, {
      eventId: stepCreatedEventId(input.runId, step.id),
      at: now,
      payload: { type: "step.created", step },
    });
    if (!created.ok) {
      return created;
    }
  }

  const running = deps.runs.appendEvent(input.runId, {
    eventId: stepRunningEventId(input.runId, step.id, attempts),
    at: now,
    payload: { type: "step.status", stepId: step.id, status: "running", attempts },
  });
  if (!running.ok) {
    return running;
  }

  const signal = combineSignals(input.signal, deps.signal);
  const retrieved = await retrieve(
    snapshot.value.run.question,
    input.queries,
    deps.retrieval,
    signal === undefined ? {} : { signal },
  );

  if (!retrieved.ok) {
    return end(input, deps, step, {
      outcome: "failed",
      code: retrieved.error.code,
      outputHash: null,
      detail: retrieved.error.message,
      documentCount: 0,
      evidenceCount: 0,
      // The adapter is the only layer that saw the header; this is where the
      // scheduler can read what it said.
      retryAfterMs: retryAfterOf(retrieved.error),
    });
  }

  const retrieval = retrieved.value;
  const counts = {
    documentCount: retrieval.documents.length,
    evidenceCount: retrieval.evidence.length,
  };
  const detail =
    retrieval.evidence.length > 0
      ? null
      : retrieval.skips.length > 0
        ? `every candidate was skipped (${String(retrieval.skips.length)} candidates: ${skipCounts(retrieval.skips)})`
        : retrieval.documents.length > 0
          ? `${String(retrieval.documents.length)} page(s) were read but yielded no passage long enough to quote`
          : `the source returned no candidate for ${String(retrieval.queries.length)} queries`;

  if (retrieval.evidence.length === 0) {
    // Nothing to store: a round that produced no evidence has no artifact, and a
    // second try at the same input would produce nothing again.
    return end(input, deps, step, { outcome: "skipped", code: null, outputHash: null, detail, ...counts });
  }

  const record: RetrievalRecord = {
    question: retrieval.question,
    queries: retrieval.queries,
    documents: retrieval.documents.map(documentRef),
    evidence: [...retrieval.evidence],
    skips: [...retrieval.skips],
    fetches: retrieval.fetches,
  };

  const stored = deps.outputs.put({
    runId: input.runId,
    stepId: step.id,
    kind: "retrieve",
    inputHash: inputHash.value,
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: record,
    createdAt: now,
  });

  if (!stored.ok) {
    // No event claims an artifact that could not be written.
    return end(input, deps, step, {
      outcome: "failed",
      code: stored.error.code,
      outputHash: null,
      detail: stored.error.message,
      ...counts,
    });
  }

  return end(input, deps, step, {
    outcome: "succeeded",
    code: null,
    outputHash: stored.value.outputHash,
    detail: null,
    ...counts,
    // The passages go back to the scheduler, which is the only caller that asks
    // whether the reading is corroborated yet: an outcome without them would make
    // every round look like it read nothing.
    evidence: [...retrieval.evidence],
  });
}

interface Ending {
  readonly outcome: StepOutcome;
  readonly code: AppErrorCode | null;
  readonly outputHash: string | null;
  readonly detail: string | null;
  readonly documentCount: number;
  readonly evidenceCount: number;
  /** Filled on the one ending that produced passages: a failed round kept none. */
  readonly evidence?: readonly Evidence[];
  /** Filled on the ending that a provider's header asked the run to wait for. */
  readonly retryAfterMs?: number | null;
}

function end(
  input: RetrieveStepInput,
  deps: RetrieveStepDeps,
  step: Step,
  ending: Ending,
): Result<RetrieveStepOutcome, AppError> {
  const ended = deps.runs.appendEvent(input.runId, {
    eventId: stepEndedEventId(input.runId, step.id, step.attempts),
    at: deps.clock.now(),
    payload: {
      type: "step.ended",
      stepId: step.id,
      outcome: ending.outcome,
      attempts: step.attempts,
      ...(ending.code === null ? {} : { code: ending.code }),
      ...(ending.outputHash === null ? {} : { outputHash: ending.outputHash }),
      ...(ending.detail === null ? {} : { detail: ending.detail }),
    },
  });

  if (!ended.ok) {
    return ended;
  }

  return ok({
    step,
    outcome: ending.outcome,
    code: ending.code,
    outputHash: ending.outputHash,
    documentCount: ending.documentCount,
    evidenceCount: ending.evidenceCount,
    detail: ending.detail,
    evidence: ending.evidence ?? [],
    shortCircuited: false,
    retryAfterMs: ending.retryAfterMs ?? null,
  });
}
