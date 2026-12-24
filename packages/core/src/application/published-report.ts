import { appError } from "../domain/errors.js";
import { REPORT_STEP_KIND } from "../domain/outcome.js";
import { publishedReportFrom } from "../domain/report.js";
import { err, ok } from "../domain/result.js";
import type { AppError } from "../domain/errors.js";
import type { Report } from "../domain/report.js";
import type { Result } from "../domain/result.js";
import type { RunStatus } from "../domain/status.js";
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

/**
 * The report a reader asks for, or the reason there is none.
 *
 * {@link latestPublishedReport} answers `null` and leaves the caller to decide
 * what that means, which is right for the gate and the report suite: they are
 * asking "did I publish anything". A reader is asking "give me this run's
 * report", and for that `null` is not an answer — it is four different answers,
 * depending on where the run is, and the reader deserves the one that applies.
 * The status is read from the same snapshot the steps came from, so the sentence
 * and the steps can never describe two different moments.
 *
 * What this does not do is look for a report somewhere else: no draft, no
 * synthesize payload, no newest artifact of any kind. The published gate output
 * is the only thing this build calls a report (ADR-0021), and a reader handed
 * anything less would cite what the gate had already refused.
 */
export function readReport(
  runs: RunStore,
  outputs: StepOutputStore,
  runId: string,
): Result<Report, AppError> {
  const snapshot = runs.getRun(runId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const report = latestPublishedReport(runs, outputs, runId);
  if (!report.ok) {
    return report;
  }
  if (report.value !== null) {
    return ok(report.value);
  }

  const { run } = snapshot.value;

  return err(
    appError("E_REPORT_NOT_FOUND", whyNoReport(run.id, run.status), {
      runId: run.id,
      status: run.status,
    }),
  );
}

/** One sentence an operator can act on: which run, how far it got, where to look. */
function whyNoReport(runId: string, status: RunStatus): string {
  switch (status) {
    case "queued":
    case "running":
      return `run ${runId} is still ${status}, so it has no report yet; watch it with \`msa run resume ${runId}\` or \`msa inspect ${runId}\``;
    case "failed":
      return `run ${runId} failed before publishing a report; \`msa inspect ${runId}\` has the log`;
    case "cancelled":
      return `run ${runId} was cancelled, so it published no report`;
    case "succeeded":
    case "degraded":
      // A run cannot claim either without a gate step having succeeded, so this
      // is a log that says one thing and holds another: worth naming as such
      // rather than dressing up as "no report yet".
      return `run ${runId} is ${status} but no gate step of it published a report; the log and the outputs disagree`;
  }
}
