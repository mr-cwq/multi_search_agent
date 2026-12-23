import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { ok } from "@msa/core";
import type {
  AppError,
  FetchTarget,
  JsonFetch,
  JsonReply,
  PoliteFetcher,
  Result,
} from "@msa/core";

/**
 * The world the cassettes were recorded from.
 *
 * A cassette is only as good as the run it copied, and a recording needs a world
 * to copy: pages on a socket, and a search provider that answers. This module
 * builds both, so recording is one call and the corpus has a single definition.
 *
 * The corpus is authored prose rather than live pages, on purpose. A public eval
 * that re-served real articles would be a copyright problem, a link-rot problem
 * and a privacy problem at once; what the regression set has to prove is that the
 * pipeline still reads a page and still finds the same passages, and authored
 * pages prove that as well as real ones while staying stable for years.
 *
 * The pages are served on loopback under a fake origin (`http://corpus.eval`),
 * because the URL is the cassette's key and has to be stable across machines and
 * runs. A mirror fetcher maps the fake origin onto the loopback port at record
 * time, and replay never needs the mapping at all: it reads from the cassette.
 */

/** The origin every recorded URL carries. Not a real host, and never dialled in replay. */
export const CANONICAL_ORIGIN = "http://corpus.eval";

export function pageUrl(slug: string): string {
  return `${CANONICAL_ORIGIN}/p/${slug}`;
}

export interface CorpusPage {
  readonly slug: string;
  readonly url: string;
  readonly html: string;
  /** The `<title>`, which is what a provider would have put in a hit. */
  readonly title: string;
  /** The first sentence and a half, which is what a provider would have summarised. */
  readonly snippet: string;
  /** How old the recorded hit claims the page is, in days. Absent when the hit was undated. */
  readonly ageDays?: number;
}

const SNIPPET_CHARS = 160;
const DAY_MS = 24 * 60 * 60 * 1000;

/** How old each page's hit claims to be. Two are undated, so both paths run. */
const AGE_DAYS: Readonly<Record<string, number>> = {
  "sqlite-fts5": 12,
  "sqlite-wal": 40,
  "node-sqlite": 90,
  "undici-pool": 5,
  readability: 30,
  "robots-spec": 3,
};

/**
 * The instant every cassette pretends to have been recorded at.
 *
 * Fixed rather than `Date.now()`, so re-seeding is byte-identical: page ages feed
 * selection, and a moving clock would reorder the very ranking the set exists to
 * hold still.
 */
export const FIXED_NOW = Date.UTC(2026, 11, 20);

function titleOf(html: string, fallback: string): string {
  const match = /<title>(?<title>[^<]*)<\/title>/u.exec(html);

  return match?.groups?.["title"]?.trim() ?? fallback;
}

function snippetOf(html: string): string {
  const body = /<article>(?<body>[\s\S]*?)<\/article>/u.exec(html)?.groups?.["body"] ?? "";
  const paragraph = /<p>(?<text>[\s\S]*?)<\/p>/u.exec(body)?.groups?.["text"] ?? "";
  const flat = paragraph.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim();

  return flat.slice(0, SNIPPET_CHARS);
}

/** One corpus page, read from `eval/corpus/<slug>.html`. */
export function readCorpusPage(dir: string, slug: string): CorpusPage {
  const html = readFileSync(join(dir, `${slug}.html`), "utf8");
  const ageDays = AGE_DAYS[slug];

  return {
    slug,
    url: pageUrl(slug),
    html,
    title: titleOf(html, slug),
    snippet: snippetOf(html),
    ...(ageDays === undefined ? {} : { ageDays }),
  };
}

/** A corpus page with its hit metadata resolved from the page itself. */
export function readCorpus(dir: string, slugs: readonly string[]): readonly CorpusPage[] {
  return slugs.map((slug) => readCorpusPage(dir, slug));
}

/** Every slug in `eval/corpus/`, so a world can be built without naming pages twice. */
export function listCorpusSlugs(dir: string): readonly string[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".html"))
    .map((file) => file.replace(/\.html$/u, ""))
    .sort();
}

export interface CorpusSite {
  readonly port: number;
  /** Every path asked for, in order: the counter a "no network" test reads. */
  requests(): readonly string[];
  close(): Promise<void>;
}

/**
 * The corpus, on a loopback port, counting what is asked of it.
 *
 * `/p/<slug>` is a page; anything else — `/robots.txt` included — is a 404, which
 * the robots policy reads as "nothing forbidden here", exactly as it would on a
 * site with no robots file.
 */
export async function startCorpusSite(
  pages: readonly CorpusPage[],
): Promise<CorpusSite> {
  const served = new Map(pages.map((page) => [`/p/${page.slug}`, page.html]));
  const requested: string[] = [];

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/";
    requested.push(path);
    const html = served.get(path);

    if (html === undefined) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("no such page");
      return;
    }

    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(html);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    port,
    requests: () => requested,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      }),
  };
}

/**
 * The provider, scripted.
 *
 * Every query gets the same four hits, drawn from the question's own sources:
 * the point of the regression set is what happens to pages after a hit, not which
 * query found them, and a uniform answer keeps the cassette small enough to read.
 * Titles and snippets come from the pages themselves, so a hit cannot describe a
 * page that says something else.
 */
export function scriptedSearch(
  pages: readonly CorpusPage[],
  now: number,
): JsonFetch {
  const body = {
    web: {
      results: pages.map((page) => ({
        url: page.url,
        title: page.title,
        description: page.snippet,
        ...(page.ageDays === undefined
          ? {}
          : { page_age: new Date(now - page.ageDays * DAY_MS).toISOString() }),
      })),
    },
  };

  return (): Promise<JsonReply> => Promise.resolve({ status: 200, body });
}

/**
 * A fetcher that dials the loopback corpus while reporting the canonical URL.
 *
 * The rewrite is the whole trick: the target handed to the inner fetcher points
 * at the port the corpus is listening on, and the page that comes back is
 * relabelled with the URL the cassette is keyed by. Document identity therefore
 * stays `http://corpus.eval/p/...` — stable across machines, ports and runs.
 */
export function mirrorFetcher(
  inner: Pick<PoliteFetcher, "fetch">,
  port: number,
): Pick<PoliteFetcher, "fetch"> {
  return {
    fetch: async (target, signal) => {
      const local = new URL(target.url);
      local.host = `127.0.0.1:${String(port)}`;

      const fetched = await inner.fetch(
        { ...target, url: local.toString(), host: "127.0.0.1", port },
        signal,
      );

      if (!fetched.ok) {
        return fetched;
      }

      return ok({ ...fetched.value, url: target.url });
    },
  };
}

/** The target a canonical corpus URL resolves to: the loopback the mirror dials. */
export function corpusResolve(): (url: string) => Promise<Result<FetchTarget, AppError>> {
  return (url) =>
    Promise.resolve(
      ok({ url, scheme: "http", host: "corpus.eval", port: 80, addresses: ["127.0.0.1"] }),
    );
}
