/**
 * Every metric family this build publishes, named and shaped in one list.
 *
 * Two readers need the same answer and must not answer it twice: the adapters
 * that register the families on a registry, and the test that asks whether a
 * scrape mentions every family the build claims. A family that exists in a
 * registration and not in this list would be a metric nobody promised; one in
 * this list that a scrape never shows would be a promise nobody kept, and both
 * are found by comparing the two sets rather than by reading the code.
 *
 * The kinds are the registry's three, and each is a promise about the numbers
 * rather than a label: a counter only goes up and ends in `_total` so `rate()`
 * means per second, a gauge is true only at the moment of the scrape, and a
 * histogram counts observations into bounds fixed here rather than at runtime.
 *
 * Labels are closed lists. A label whose value comes from data — a URL, a
 * question, an error message — turns one series into as many as one run happened
 * to see, which is what makes a scrape expensive to keep. The lists live beside
 * the families they belong to; `application/metrics-report.ts` is the only place
 * that fills them from a log, and it may only pick values the domain exports.
 */

/** The registry's three kinds; the domain owns the word because a family is one. */
export type MetricKind = "counter" | "gauge" | "histogram";

/**
 * From one second to half an hour: a run that reads the web lives in this range.
 *
 * Coarser than the registry's default ladder on purpose — a bucket at 50 ms would
 * be empty in every honest run, and an always-empty bucket teaches a reader to
 * ignore the histogram.
 */
export const RUN_DURATION_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 1800] as const;

/** One family name, spelled once: a rename that misses one use fails to compile. */
export const METRIC_NAMES = {
  runTotal: "msa_run_total",
  stepTotal: "msa_step_total",
  stepRetryTotal: "msa_step_retry_total",
  stepReopenTotal: "msa_step_reopen_total",
  runDegradedTotal: "msa_run_degraded_total",
  claimTotal: "msa_claim_total",
  claimUnsupportedTotal: "msa_claim_unsupported_total",
  citationOfferedTotal: "msa_citation_offered_total",
  citationResolvedTotal: "msa_citation_resolved_total",
  tokensTotal: "msa_tokens_total",
  costMicroUsdTotal: "msa_cost_micro_usd_total",
  runDuration: "msa_run_duration_seconds",
  sourceHitTotal: "msa_source_hit_total",
  sourceFailTotal: "msa_source_fail_total",
  fetchBytesTotal: "msa_fetch_bytes_total",
  buildInfo: "msa_build_info",
} as const;

export type MetricName = (typeof METRIC_NAMES)[keyof typeof METRIC_NAMES];

export interface MetricFamily {
  readonly name: MetricName;
  readonly kind: MetricKind;
  readonly help: string;
  readonly labelNames: readonly string[];
  /** Empty for everything but a histogram: only buckets are decided at registration. */
  readonly buckets: readonly number[];
}

const NO_BUCKETS: readonly number[] = [];

/**
 * The sixteen families, in the order a reader meets them: what a run was, what
 * its steps did, what it gave up, what its report claimed, what it spent, how long
 * it took, what its queries saw, and which build answered.
 *
 * Every family here can appear in a scrape: the twelve a fold derives from events
 * or copies out of a `run.metrics`, the three retrieval counters a run reports
 * about itself, and the build that answers. `msa_evidence_count` is deliberately
 * absent — it is a gauge the run's process holds while it works, and a gauge has no
 * place in a ledger (ADR-0023), so a read side that claimed it would promise a
 * sample it can never produce.
 */
export const METRIC_FAMILIES: readonly MetricFamily[] = [
  {
    name: METRIC_NAMES.runTotal,
    kind: "counter",
    help: "Runs in the store, by the status each one reached",
    labelNames: ["status"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.stepTotal,
    kind: "counter",
    help: "Step attempts that ended, by step kind and how the attempt ended",
    labelNames: ["kind", "outcome"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.stepRetryTotal,
    kind: "counter",
    help: "Step attempts retried, by whether the failure was transport or semantic",
    labelNames: ["retry_class"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.stepReopenTotal,
    kind: "counter",
    help: "Finished steps opened again because their product was missing, by cause",
    labelNames: ["cause"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.runDegradedTotal,
    kind: "counter",
    help: "Times a run shrank what it promised, by the reason it gave",
    labelNames: ["reason"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.claimTotal,
    kind: "counter",
    help: "Claims the support gate judged, by whether it kept them",
    labelNames: ["decision"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.claimUnsupportedTotal,
    kind: "counter",
    help: "Claims the gate refused, by the reason it refused them",
    labelNames: ["reason"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.citationOfferedTotal,
    kind: "counter",
    help: "Citations claims offered; naming one piece of evidence twice is two offers",
    labelNames: [],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.citationResolvedTotal,
    kind: "counter",
    help: "Offered citations whose evidence the store still held",
    labelNames: [],
    buckets: NO_BUCKETS,
  },
  // What the model calls cost. The numbers ride in `step.ended` with the attempt
  // that spent them, so a total is a fold like any other count — only a duration
  // needs a witness, because no log can say how long a silence lasted.
  {
    name: METRIC_NAMES.tokensTotal,
    kind: "counter",
    help: "Tokens a run spent on model calls, by step kind and direction",
    labelNames: ["kind", "direction"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.costMicroUsdTotal,
    kind: "counter",
    help: "Micro dollars a run spent on model calls, priced by the list each event names",
    labelNames: [],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.runDuration,
    kind: "histogram",
    help: "How long a run took, from created to terminal",
    labelNames: [],
    buckets: RUN_DURATION_BUCKETS,
  },
  // The three retrieval counters a run reports about itself. They arrive in a
  // `run.metrics` snapshot rather than being counted here: a query is sent by the
  // process that ran the run, and the request counts are what that process saw.
  {
    name: METRIC_NAMES.sourceHitTotal,
    kind: "counter",
    help: "Queries asked of a source, by whether any hit came back",
    labelNames: ["outcome"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.sourceFailTotal,
    kind: "counter",
    help: "Queries a source failed to answer, by reason",
    labelNames: ["reason"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.fetchBytesTotal,
    kind: "counter",
    help: "Decoded bytes of pages that reached extraction",
    labelNames: ["kind"],
    buckets: NO_BUCKETS,
  },
  {
    name: METRIC_NAMES.buildInfo,
    kind: "gauge",
    help: "Build information for the running service.",
    labelNames: ["version", "node"],
    buckets: NO_BUCKETS,
  },
];
