import { z } from "zod";

import type { MetricsReport } from "../domain/metrics.js";

import { CounterSampleSchema, HistogramSampleSchema } from "./run-event.js";

/**
 * Where the JSON face lives, as one literal both sides import.
 *
 * It is here rather than in `apps/api` because the page has to know it too, and a path
 * written twice is a path that drifts silently: the API would keep answering an address
 * nobody asks, and the page would keep asking an address nobody answers. The address is
 * a contract, so it sits beside the shape (ADR-0028).
 */
export const METRICS_JSON_PATH = "/ui/metrics";

/**
 * The JSON read face of the metrics fold (ADR-0028).
 *
 * The samples are the *same* schemas `run.metrics` already carries, imported rather
 * than re-declared: "what one sample looks like" has one answer in this repository, and
 * a second copy here is how the two would start disagreeing. What is new is `families`
 * — the `# TYPE` and `# HELP` lines as data — because a page that renders a table needs
 * to know a family's kind without parsing text.
 *
 * `satisfies z.ZodType<MetricsReport>` is the anti-drift hinge, as on `RunSchema`: change
 * `MetricsReport` without changing this, or the reverse, and `pnpm typecheck` fails.
 */
export const MetricsReportSchema = z
  .object({
    build: z.object({ version: z.string().min(1), node: z.string().min(1) }).strict(),
    families: z.array(
      z
        .object({
          name: z.string().min(1),
          // `untyped` is a legal answer in the text vocabulary — a family carried
          // without a `# TYPE` line — so the shape admits it even though this build's
          // registry always knows a registered family's kind.
          type: z.enum(["counter", "gauge", "histogram", "untyped"]),
          help: z.string(),
        })
        .strict(),
    ),
    counters: z.array(CounterSampleSchema),
    histograms: z.array(HistogramSampleSchema),
  })
  .strict() satisfies z.ZodType<MetricsReport>;
