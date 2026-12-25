import { RunSnapshotSchema } from "@msa/core/browser";
import type { RunSnapshot } from "@msa/core/browser";
import { z } from "zod";

import type { Client, Loaded } from "./client";

/**
 * `GET /runs`, validated and put in the order the page promises.
 *
 * The envelope is declared here rather than in core because it belongs to the route,
 * not to the domain: core knows what a snapshot is, `apps/api` decides that a list
 * of them travels as `{ runs: [...] }`. Declaring it `strict` is the point — if the
 * route starts answering `{ items: [...] }`, the page says "this is not the shape I
 * can read" instead of showing an empty library.
 */
export const RunsResponseSchema = z.object({ runs: z.array(RunSnapshotSchema) }).strict();

/** How many rows the index asks for. The API's own ceiling is 100. */
export const RUN_ROW_LIMIT = 20;

/**
 * Newest first.
 *
 * The store already answers in that order, and this still sorts: the page's promise
 * is about the page, and a promise that depends on the caller's ordering is a promise
 * that breaks the day someone adds `?order=`. Cheap on twenty rows, and it is what
 * makes the descending-order assertion a property of this function rather than of
 * SQLite.
 */
export async function fetchRuns(
  client: Client,
  limit: number = RUN_ROW_LIMIT,
  signal?: AbortSignal,
): Promise<Loaded<readonly RunSnapshot[]>> {
  const loaded = await client.get(
    `/runs?limit=${String(limit)}`,
    RunsResponseSchema,
    signal === undefined ? {} : { signal },
  );

  if (!loaded.ok) {
    return loaded;
  }

  return {
    ok: true,
    value: [...loaded.value.runs].sort((left, right) => right.run.createdAt - left.run.createdAt),
  };
}
