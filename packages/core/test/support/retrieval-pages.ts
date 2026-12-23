import { readFileSync } from "node:fs";

/**
 * The three pages the retrieval suite fetches, and where the fixture site serves
 * them.
 *
 * They are files rather than strings because the suite is about what happens to
 * a real page: the repost shares its body with the primary but not its masthead
 * or its framing sentence, which is exactly the case the near-duplicate check
 * exists for.
 */

export const RETRIEVAL_ROUTES = {
  primary: "/r/primary",
  repost: "/r/repost",
  other: "/r/other",
} as const;

export type RetrievalPageName = keyof typeof RETRIEVAL_ROUTES;

function bytesOf(name: RetrievalPageName): Buffer {
  const path = new URL(`../fixtures/retrieval/${name}.html`, import.meta.url);

  return Buffer.from(readFileSync(path, "utf8"), "utf8");
}

/** Route → the HTML to serve there. */
export const RETRIEVAL_PAGES: ReadonlyMap<string, Buffer> = new Map(
  (Object.keys(RETRIEVAL_ROUTES) as RetrievalPageName[]).map(
    (name) => [RETRIEVAL_ROUTES[name], bytesOf(name)] as const,
  ),
);
