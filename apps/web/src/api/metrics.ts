import { METRICS_JSON_PATH, MetricsReportSchema } from "@msa/core/browser";
import type { MetricsReport } from "@msa/core/browser";

import type { Client, Loaded } from "./client";

/**
 * `GET /ui/metrics`, validated with the schema the producing side wrote (ADR-0028).
 *
 * The path is core's constant, the same one the API registers the route at: `/metrics`
 * answers Prometheus text for a scrape, and this page is a reader, not a scraper. Same
 * fold, two faces.
 *
 * Nothing is sorted or reshaped here. The server's order — families by name, samples by
 * label — is the order the fold produced, and a page that re-sorted would be a second
 * opinion about what "the same numbers" looks like.
 */

export async function fetchMetrics(
  client: Client,
  signal?: AbortSignal,
): Promise<Loaded<MetricsReport>> {
  return client.get(
    METRICS_JSON_PATH,
    MetricsReportSchema,
    signal === undefined ? {} : { signal },
  );
}
