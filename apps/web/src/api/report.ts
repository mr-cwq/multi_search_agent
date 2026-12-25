import { ReportDocumentSchema, type Report } from "@msa/core/browser";

import type { Client } from "./client";
import type { Failure } from "./failure";

/**
 * `GET /runs/:id/report`, and the three answers that endpoint actually gives.
 *
 * They are three because the page has to say three different things, and none of
 * them is "something went wrong" in the abstract:
 *
 * - **report** — the document, validated against the schema the API writes it from.
 * - **missing** — `404 E_REPORT_NOT_FOUND`: this run has no report *yet*, or it
 *   will never have one. Which of the two is the run's status question, not this
 *   route's, so the result carries the code and the message and nothing more.
 * - **failed** — everything else: a refused request with another code, an
 *   unreachable API, or a 200 whose body this build cannot read. The `Failure`
 *   keeps its own three-way distinction (see `api/failure.ts`) so the page can
 *   still tell a contract failure from a store error.
 *
 * The split is made here rather than in a view because the same mapping is needed
 * by the report page and by the copy/download controls, and two copies of "which
 * 404 means what" is one copy too many.
 */

export type ReportAnswer =
  | { readonly kind: "report"; readonly report: Report }
  | { readonly kind: "missing"; readonly message: string }
  | { readonly kind: "failed"; readonly failure: Failure };

/** The one code that means "no report", rather than "the store could not answer". */
export const REPORT_NOT_FOUND = "E_REPORT_NOT_FOUND";

export async function fetchReport(
  client: Client,
  id: string,
  signal?: AbortSignal,
): Promise<ReportAnswer> {
  const loaded = await client.get(
    `/runs/${encodeURIComponent(id)}/report`,
    ReportDocumentSchema,
    signal === undefined ? {} : { signal },
  );

  if (loaded.ok) {
    return { kind: "report", report: loaded.value };
  }

  const { failure } = loaded;
  if (failure.kind === "refused" && failure.code === REPORT_NOT_FOUND) {
    return { kind: "missing", message: failure.message };
  }

  return { kind: "failed", failure };
}
