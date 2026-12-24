import type { AppError, AppErrorCode } from "../domain/errors.js";
import { appError } from "../domain/errors.js";
import { GATE_VERSION } from "../domain/claim.js";
import type { ReportStats } from "../domain/claim.js";
import { claimDraftOf, publishedReportFrom, reportOf } from "../domain/report.js";
import type { ClaimDraftReport, Report } from "../domain/report.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { StepOutcome } from "../domain/run-event.js";
import type { Step } from "../domain/run.js";
import { currentPayload, STEP_OUTPUT_SCHEMA_VERSION } from "../domain/step-output.js";
import {
  inputHashOf,
  passStepIdOf,
  stepCreatedEventId,
  stepEndedEventId,
  stepRunningEventId,
} from "../domain/step-key.js";
import { judgeSupport } from "../domain/support-gate.js";
import type { ResolveEvidence, ResolvedEvidence } from "../domain/support-gate.js";
import type { Clock } from "../ports/clock.js";
import type { EvidenceStore } from "../ports/evidence-store.js";
import type { RunStore } from "../ports/run-store.js";
import type { StepOutputStore } from "../ports/step-output-store.js";
import type { StepCall } from "./pipeline-steps.js";

/**
 * The step that answers a different question from its predecessor: synthesize
 * says what the model claimed, `support-gate` says what this system will stand
 * behind.
 *
 * **It judges what is stored, not what is in memory.** The draft is read back out
 * of the side table, together with the manifest of what the model was shown, and
 * every citation is resolved against the evidence store. That is what makes a
 * verification of a resumed run the same verification: the two inputs are two
 * artifacts, and an artifact is written once.
 *
 * **The gate's rules are part of its identity.** `inputHash` covers the draft and
 * the gate version, so a run verified under one set of rules can never be mistaken
 * for one verified under another. There is no in-place rejudgement — a published
 * report is a fact — so the same run asking under a different version is a
 * conflict rather than a rewrite (ADR-0021).
 *
 * **A store fault is not a model fault.** The gate reports `missing_evidence` when
 * the store says it has no such row. A store that cannot answer at all is a
 * failure of this step, and folding it into `missing_evidence` would publish a
 * quality signal for a bug.
 *
 * **An empty report is not a report.** Every claim refused is `E_NO_SUPPORTED_CLAIM`
 * and no artifact — distinct from `E_NO_EVIDENCE`, because "nothing was read" and
 * "nothing written could be supported" are different problems with different fixes.
 */

export interface VerifyStepInput {
  readonly runId: string;
  /** The digest of the draft this judgement is derived from: the synthesize artifact. */
  readonly upstreamHash: string;
  /**
   * Which pass at the report is being judged: 1 for the first draft, 2 for the
   * revision a run writes after the first judgement refused too much. A second
   * judgement is a second step (`support-gate-r4`), because a published report is
   * not rejudged in place — the revision stands beside it.
   */
  readonly pass: number;
  /** The round the pass covers, which is what the revision's step id names. */
  readonly round: number;
}

export interface VerifyStepDeps {
  readonly runs: RunStore;
  readonly outputs: StepOutputStore;
  readonly evidence: EvidenceStore;
  readonly clock: Clock;
  /** SHA-256 in production; both the step's identity and its artifact digest. */
  readonly hash: (text: string) => string;
  /**
   * The gate rules in force. `GATE_VERSION` in production; injectable so a test can
   * prove that a bump is a different input rather than the same judgement twice.
   */
  readonly gateVersion?: number | undefined;
}

export interface VerifyStepResult extends StepCall {
  /** Whether a report was published. `false` is what makes the run `failed`. */
  readonly hasReport: boolean;
  /** What the gate counted, for a scheduler deciding whether a retry is worth it. */
  readonly stats: ReportStats | null;
}

/**
 * Resolves citations against the evidence store, and remembers any failure that
 * was not "no such row".
 *
 * The gate's resolver returns `null` for "not there"; a locked table is not that,
 * and letting it look like one would turn a store fault into a claim that the
 * model cited nothing.
 */
function resolverOf(evidence: EvidenceStore, trouble: { code: AppErrorCode | null }): ResolveEvidence {
  return (evidenceId: string): ResolvedEvidence | null => {
    const found = evidence.getEvidence(evidenceId);
    if (!found.ok) {
      if (found.error.code !== "E_STORE_NOT_FOUND" && trouble.code === null) {
        trouble.code = found.error.code;
      }

      return null;
    }

    const document = evidence.getDocument(found.value.documentId);
    if (!document.ok) {
      if (document.error.code === "E_STORE_NOT_FOUND") {
        // The row survives its page: nothing is left to check the quote against.
        return { evidence: found.value, document: null };
      }

      if (trouble.code === null) {
        trouble.code = document.error.code;
      }

      return null;
    }

    return { evidence: found.value, document: document.value };
  };
}

/** The draft this run wrote, or why it cannot be judged. */
function draftOf(
  deps: VerifyStepDeps,
  runId: string,
  steps: readonly Step[],
): Result<ClaimDraftReport, AppError> {
  const written = steps.filter((step) => step.kind === "synthesize" && step.status === "succeeded");
  const latest = [...written].sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id))[0];

  if (latest === undefined) {
    return err(
      appError("E_STORE_NOT_FOUND", `${runId} has no finished synthesis, so there is nothing to verify`, {
        runId,
        reason: "no_draft",
      }),
    );
  }

  const stored = deps.outputs.get(runId, latest.id);
  if (!stored.ok) {
    // Only "the store says it is not there" is this step's own story. Any other
    // refusal — a schema this build cannot read, a locked table — is the store's
    // answer, and renaming it "draft missing" would send the operator to re-run a
    // report that fails the same way.
    return stored.error.code === "E_STORE_NOT_FOUND"
      ? err(
          appError("E_STORE_NOT_FOUND", `${runId} ${latest.id} succeeded but its draft is missing`, {
            stepId: latest.id,
            reason: "draft_missing",
          }),
        )
      : err(stored.error);
  }

  // A row is not the same thing as a row this build can read. Asking for the
  // payload first turns a rollback deploy over a newer database into
  // `E_STORE_SCHEMA_TOO_NEW` — which says what happened — instead of a shape sniff
  // that calls every field it does not recognise absent.
  const readable = currentPayload(stored.value);
  if (!readable.ok) {
    return readable;
  }

  const draft = claimDraftOf(readable.value);
  if (draft === null) {
    return err(
      appError("E_STORE_NOT_FOUND", `${runId} ${latest.id} stored something that is not a draft report`, {
        stepId: latest.id,
        reason: "draft_unreadable",
      }),
    );
  }

  return ok(draft);
}

interface Ending {
  readonly outcome: StepOutcome;
  readonly code: AppErrorCode | null;
  readonly detail: string | null;
  readonly report: Report | null;
  readonly stats: ReportStats | null;
  /** The digest of the artifact `step.ended` cites; `null` when nothing was stored. */
  readonly outputHash: string | null;
}

/**
 * Judges the draft this run stored, and publishes a report if anything survived.
 *
 * **Synchronous on purpose.** There is nothing here to await: the gate is a pure
 * function, and both stores this step touches answer from memory or from a local
 * database. A promise would be a shape borrowed from the step next door, and a
 * caller that has to `await` a local read learns nothing from it. The pipeline
 * port wraps it in one because a step is always awaited by the scheduler.
 */
export function runVerifyStep(
  input: VerifyStepInput,
  deps: VerifyStepDeps,
): Result<VerifyStepResult, AppError> {
  const stepId = passStepIdOf("support-gate", input.round, input.pass);
  if (!stepId.ok) {
    return stepId;
  }

  const gateVersion = deps.gateVersion ?? GATE_VERSION;
  const inputHash = inputHashOf(
    {
      kind: "support-gate",
      round: null,
      upstreamHash: input.upstreamHash,
      // The rules are an input: the same draft judged under other rules is another
      // judgement, not a replay of this one (ADR-0021).
      params: { gateVersion },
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
    if (existing.inputHash !== inputHash.value) {
      return err(
        appError(
          "E_STORE_CONFLICT",
          `${input.runId} already has a report judged under other rules; a published report is not rejudged in place`,
          { stepId: stepId.value, reason: "gate_input_changed" },
        ),
      );
    }

    if (existing.status === "succeeded") {
      const stored = deps.outputs.get(input.runId, stepId.value);
      if (!stored.ok) {
        return stored.error.code === "E_STORE_NOT_FOUND"
          ? err(
              appError("E_STORE_NOT_FOUND", `${input.runId} ${stepId.value} succeeded but its report is missing`, {
                stepId: stepId.value,
                reason: "output_missing",
              }),
            )
          : err(stored.error);
      }

      // A row this build cannot read is reported as the version problem it is, not
      // as a missing report: the operator's next move is to run the build that
      // wrote it, and "missing" would send them to re-run this one.
      const published = publishedReportFrom(stored.value);
      if (!published.ok) {
        return published;
      }

      if (published.value === null) {
        return err(
          appError("E_STORE_NOT_FOUND", `${input.runId} ${stepId.value} succeeded but its report is missing`, {
            stepId: stepId.value,
            reason: "output_missing",
          }),
        );
      }

      return ok({
        stepId: stepId.value,
        outcome: "succeeded",
        code: null,
        attempts: existing.attempts,
        // The verification already happened, and it degraded nothing then either.
        degrade: null,
        hasReport: true,
        stats: published.value.stats,
      });
    }

    if (existing.status !== "pending") {
      return err(
        appError(
          "E_STORE_CONFLICT",
          existing.status === "running"
            ? `${input.runId} ${stepId.value} is already running; an attempt is in flight`
            : `${input.runId} ${stepId.value} ended ${existing.status}; the next attempt begins with step.retried`,
          { stepId: stepId.value, reason: existing.status === "running" ? "step_in_flight" : "step_not_retried" },
        ),
      );
    }
  }

  const now = deps.clock.now();
  const attempts = existing === undefined ? 1 : Math.max(existing.attempts, 1);
  const step: Step = {
    id: stepId.value,
    runId: input.runId,
    kind: "support-gate",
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

  const draft = draftOf(deps, input.runId, snapshot.value.steps);
  if (!draft.ok) {
    return end(deps, input, step, {
      outcome: "failed",
      code: draft.error.code,
      detail: draft.error.message,
      report: null,
      stats: null,
      outputHash: null,
    });
  }

  const trouble: { code: AppErrorCode | null } = { code: null };
  const judged = judgeSupport(
    { sections: draft.value.sections, shown: draft.value.shown },
    resolverOf(deps.evidence, trouble),
  );

  if (trouble.code !== null) {
    // The store could not answer every question: the judgement is incomplete, and an
    // incomplete judgement published as a report would blame the model for a fault
    // in the store.
    return end(deps, input, step, {
      outcome: "failed",
      code: trouble.code,
      detail: `the evidence store could not answer every citation of ${draft.value.title}`,
      report: null,
      // No stats: a judgement with unanswered questions is not a ratio worth logging.
      stats: null,
      outputHash: null,
    });
  }

  if (judged.stats.claimsTotal === 0) {
    return end(deps, input, step, {
      outcome: "failed",
      code: "E_NO_SUPPORTED_CLAIM",
      detail: `every one of ${String(judged.stats.unsupportedTotal)} claims in the draft was refused, so there is no report to publish`,
      report: null,
      stats: judged.stats,
      outputHash: null,
    });
  }

  const report = reportOf(draft.value.title, judged.sections, {
    citations: judged.citations,
    unsupported: judged.unsupported,
    stats: judged.stats,
    metadata: { ...draft.value.metadata, gateVersion },
  });

  const stored = deps.outputs.put({
    runId: input.runId,
    stepId: step.id,
    kind: "support-gate",
    inputHash: inputHash.value,
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: report,
    createdAt: now,
  });
  if (!stored.ok) {
    return end(deps, input, step, {
      outcome: "failed",
      code: stored.error.code,
      detail: stored.error.message,
      report: null,
      stats: judged.stats,
      outputHash: null,
    });
  }

  return end(deps, input, step, {
    outcome: "succeeded",
    code: null,
    detail: null,
    report,
    stats: judged.stats,
    outputHash: stored.value.outputHash,
  });
}

function end(
  deps: VerifyStepDeps,
  input: VerifyStepInput,
  step: Step,
  ending: Ending,
): Result<VerifyStepResult, AppError> {
  const ended = deps.runs.appendEvent(input.runId, {
    eventId: stepEndedEventId(input.runId, step.id, step.attempts),
    at: deps.clock.now(),
    payload: {
      type: "step.ended",
      stepId: step.id,
      outcome: ending.outcome,
      attempts: step.attempts,
      ...(ending.code === null ? {} : { code: ending.code }),
      ...(ending.detail === null ? {} : { detail: ending.detail }),
      // The same numbers as the artifact, written once from the judgement rather
      // than recomputed here: a dashboard and a reader must not disagree.
      ...(ending.stats === null ? {} : { stats: ending.stats }),
      ...(ending.outputHash === null ? {} : { outputHash: ending.outputHash }),
    },
  });

  if (!ended.ok) {
    return ended;
  }

  return ok({
    stepId: step.id,
    outcome: ending.outcome,
    code: ending.code,
    attempts: step.attempts,
    degrade: null,
    hasReport: ending.report !== null,
    stats: ending.stats,
  });
}
