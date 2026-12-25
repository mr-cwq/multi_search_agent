import { RunEventSchema, RunSchema, StepSchema } from "@msa/core/browser";
import { z } from "zod";

import type { Client, Loaded } from "./client";

/**
 * `GET /runs/:id`, validated, and with the log the page draws its timeline from.
 *
 * The envelope is the route's, not the domain's: core knows what a run, a step and an
 * event are; `apps/api` decides that one run travels as `{run, steps, lastSeq, events}`.
 * `strict` for the reason the list's envelope is strict — a route that starts sending a
 * fifth block must make this page say "I cannot read this" rather than render a page
 * that silently lacks it.
 *
 * `events` is the whole log, not a page of it: the timeline is the log, and a reader
 * looking for the line where a step failed cannot be told to scroll.
 */
export const RunDetailResponseSchema = z
  .object({
    run: RunSchema,
    steps: z.array(StepSchema),
    lastSeq: z.number().int().nonnegative(),
    events: z.array(RunEventSchema),
  })
  .strict();

export type RunDetailBody = z.infer<typeof RunDetailResponseSchema>;

export async function fetchRunDetail(
  client: Client,
  id: string,
  signal?: AbortSignal,
): Promise<Loaded<RunDetailBody>> {
  return client.get(
    `/runs/${encodeURIComponent(id)}`,
    RunDetailResponseSchema,
    signal === undefined ? {} : { signal },
  );
}
