/**
 * What a browser may know about this repository (ADR-0025).
 *
 * The barrel `index.ts` re-exports adapters, and the first one that touches disk
 * or a socket makes the module graph unbundleable: `better-sqlite3` is a native
 * addon, and `node:fs` does not exist in a page. So the web gets its own door, and
 * what stands behind the door is only the vocabulary that has to be the *same
 * object* on both sides — not a copy that drifts, not a second implementation of
 * the same rule.
 *
 * Everything here is re-exported, never redefined. `packages/core/test/browser.test.ts`
 * walks the import closure and fails if anything behind this file reaches for
 * `node:` or for a package outside the allowlist; `test/guards/boundaries.test.ts`
 * proves that a direct import of an adapter from this file turns lint red.
 *
 * Two rules for editing it:
 *
 * - **`export type` for types, `export` for values.** `verbatimModuleSyntax` is on,
 *   so a type that leaks into the runtime list would be a runtime import of a
 *   module that may not be loadable.
 * - **Nothing here that a web view does not already need.** This widens the
 *   package's public API, and every name added is a compatibility promise.
 */

/* Status: the closed sets a view switches on, and the table that says which edges
 * exist — a view that drew its own would be a second opinion about the legal
 * statuses, which is exactly the drift this door exists to prevent. */
export {
  RUN_STATUSES,
  RUN_TRANSITIONS,
  STEP_REOPENABLE,
  STEP_STATUSES,
  STEP_TRANSITIONS,
  canTransition,
  isTerminalStatus,
  type RunStatus,
  type StepStatus,
} from "./domain/status.js";

/* Why a claim was refused. Four codes, and a reader needs the same four strings
 * the report and `msa inspect` print. */
export { UNSUPPORTED_REASONS, type UnsupportedReason } from "./domain/claim.js";

/* The failure vocabulary and the registry that classifies it: a view groups by
 * `category`, never by matching individual codes. */
export {
  APP_ERROR_CODES,
  type AppErrorCategory,
  type AppErrorCode,
} from "./domain/errors.js";
export { ERROR_REGISTRY, categoryOf, type ErrorFacet } from "./contracts/errors.js";

/* Metric names and the sixteen families, so a table's rows are the families the
 * process actually emits rather than a list typed into a component. */
export {
  METRIC_FAMILIES,
  METRIC_NAMES,
  type MetricFamily,
  type MetricKind,
  type MetricName,
} from "./domain/metric-inventory.js";

/* The schemas. A response is validated with the schema the producing side wrote,
 * which is the only way "every response goes through zod" means anything. */
export { RunSchema, RunSnapshotSchema, StepSchema } from "./contracts/run.js";
export { RunEventPayloadSchema, RunEventSchema } from "./contracts/run-event.js";
export { CitationSchema, ClaimSchema, ReportAnswerSchema, ReportStatsSchema } from "./contracts/report.js";
/* The published report, whole: a page that reads `GET /runs/:id/report` gets all
 * six blocks or a contract failure. The per-piece schemas above describe parts of
 * it; this one is the document. */
export { ReportDocumentSchema } from "./contracts/report-document.js";
export { METRICS_JSON_PATH, MetricsReportSchema } from "./contracts/metrics-snapshot.js";

/* The Markdown view of a report. Copied from a page, it is the same string
 * `msa run report` prints, because it is the same function — a second rendering in
 * the browser would be a second answer to "what does this report look like". */
export { markdownOf } from "./domain/report.js";

/* One fact, one line: the timeline renders what `msa inspect` prints, because it
 * calls the same function. */
export { describeEvent } from "./application/describe-event.js";

/* Which steps failed and why: the same list `msa inspect failures` prints, codes and
 * all. `detail` is not masked — masking is the printer's job, and this is not one. */
export { failuresOf, type StepFailure } from "./application/step-failures.js";

/* How long each step took, `null` where the log has no end for it, so a bar is never
 * drawn for a duration nobody measured. */
export { stepTimingsOf, type StepTiming } from "./application/step-summary.js";

/* What a run has spent: a fold over the log, not a counter kept beside it. */
export { usageOf } from "./application/run-usage.js";

/* The shapes those two functions take and return. `export type` keeps them out of
 * the runtime graph; without them the functions above could not be called from
 * TypeScript at all. */
export type { RunEvent } from "./domain/run-event.js";
export type { RunSnapshot } from "./domain/run-event.js";
export type { Step } from "./domain/run.js";
export type { Usage } from "./domain/usage.js";
export type { Report } from "./domain/report.js";
export type { UnsupportedClaim, Citation, Claim, ReportStats } from "./domain/claim.js";
export type { CounterSample, HistogramSample, MetricFamilyInfo, MetricsReport } from "./domain/metrics.js";
