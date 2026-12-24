import { publishedReportFrom } from "../domain/report.js";
import type { Report } from "../domain/report.js";
import { REPORT_STEP_KIND } from "../domain/outcome.js";
import { ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { AppError } from "../domain/errors.js";
import type { RunStore } from "../ports/run-store.js";
import type { StepOutputStore } from "../ports/step-output-store.js";

/**
 * Which artifact a reader is handed: the newest judgement that published one.
 *
 * A run that recovered from a refusal has two of them — `support-gate` judged the
 * first draft and `support-gate-r4` judged the revision — and the second does not
 * replace the first, because a published report is a fact (ADR-0021). So "the
 * report" cannot be the step id `support-gate`: that would answer a reader with
 * the draft the gate had just refused and the run had then improved on. It is the
 * newest succeeded gate step, ordered the way the projection orders steps
 * (`createdAt`, then id), read through {@link publishedReportFrom} so a row this
 * build cannot parse is a version error rather than an absent report.
 */
export function latestPublishedReport(
  runs: RunStore,
  outputs: StepOutputStore,
  runId: string,
): Result<Report | null, AppError> {
  const snapshot = runs.getRun(runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const judged = snapshot.value.steps
    .filter((step) => step.kind === REPORT_STEP_KIND && step.status === "succeeded")
    .sort((left, right) => left.createdAt - right.createdAt || compareIds(left.id, right.id));
  const newest = judged.at(-1);
  if (newest === undefined) {
    return ok(null);
  }

  const stored = outputs.get(runId, newest.id);
  if (!stored.ok) {
    return stored;
  }

  return publishedReportFrom(stored.value);
}

/** Deterministic tie-break for two steps created in the same millisecond. */
function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
