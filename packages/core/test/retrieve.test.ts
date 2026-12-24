import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createUndiciFetchPort } from "../src/adapters/http/undici-fetch-port.js";
import { createRobotsParser } from "../src/adapters/http/robots-parser.js";
import { sha256Hex } from "../src/adapters/ids/hash.js";
import { createMemoryEvidenceStore } from "../src/adapters/memory/evidence-store.js";
import { createDeterministicRewriter } from "../src/adapters/rewrite/deterministic.js";
import { createReadabilityExtractor } from "../src/adapters/extract/readability-extractor.js";
import { retrieve } from "../src/application/retrieve.js";
import type { RetrieveDeps } from "../src/application/retrieve.js";
import { createPoliteFetcher } from "../src/application/polite-fetch.js";
import { createRobotsPolicy } from "../src/application/robots-policy.js";
import type { Result } from "../src/domain/result.js";
import { ok } from "../src/domain/result.js";
import type { SearchHit } from "../src/domain/search-hit.js";
import { isAnchored } from "../src/domain/passage.js";
import type { EvidenceStore } from "../src/ports/evidence-store.js";
import type { PoliteFetcher } from "../src/application/polite-fetch.js";
import type { AppError } from "../src/domain/errors.js";
import { MetricsRegistry } from "../src/observability/metrics.js";
import { createRetrievalMetrics } from "../src/observability/retrieval-metrics.js";

import { recorded } from "./support/brave-cassette.js";
import { createFakeClock } from "./support/fake-clock.js";
import { startFixtureSite } from "./support/fixture-site.js";
import type { FixtureSite } from "./support/fixture-site.js";
import { hopResolver } from "./support/loopback.js";
import { RETRIEVAL_ROUTES } from "./support/retrieval-pages.js";

/**
 * One question, all the way down: rewrite, a recorded source, selection, real
 * sockets on loopback, the real extractor, the real store.
 *
 * The search leg is fed from the recorded Brave body — titles, snippets and dates
 * are what the provider actually said — with only the hosts remapped onto the
 * fixture site, because a recorded URL cannot be fetched from a test machine.
 * Everything after the hits is the production path.
 */

const USER_AGENT = "multi-search-agent/0.1.0 (+https://github.com/mr-cwq/multi_search_agent)";

interface RecordedResult {
  readonly title: string;
  readonly url: string;
  readonly description: string;
  readonly page_age?: string;
}

function recordedResults(): readonly RecordedResult[] {
  const payload = recorded("web-search") as {
    readonly web: { readonly results: readonly RecordedResult[] };
  };

  return payload.web.results;
}

/** The n-th recorded result, or a loud failure: the cassette is an input, not a guess. */
function resultAt(index: number): RecordedResult {
  const result = recordedResults()[index];

  if (result === undefined) {
    throw new Error(`the recorded web-search body has no result ${String(index)}`);
  }

  return result;
}

function hitAt(index: number, url: string): SearchHit {
  const result = resultAt(index);

  return {
    url,
    title: result.title,
    snippet: result.description,
    publishedAt: result.page_age === undefined ? null : Date.parse(result.page_age),
  };
}

interface Harness {
  readonly site: FixtureSite;
  readonly store: EvidenceStore;
  readonly registry: MetricsRegistry;
  readonly deps: RetrieveDeps;
  /** The fixture site's origin, so a case can name the URLs it asserts on. */
  readonly origin: string;
  /** How many sub-queries the loop asked the source for. */
  searched(): number;
  close(): Promise<void>;
}

async function harness(
  fetcher?: (inner: PoliteFetcher) => Pick<PoliteFetcher, "fetch">,
): Promise<Harness> {
  const site = await startFixtureSite();
  const clock = createFakeClock();
  const resolve = hopResolver(site);
  const port = createUndiciFetchPort({ resolve });
  const robots = createRobotsPolicy({
    port,
    resolve,
    parser: createRobotsParser(),
    clock,
    userAgent: USER_AGENT,
  });
  const polite = createPoliteFetcher({ port, robots, clock, policy: { hostGapMs: 0 } });
  const store = createMemoryEvidenceStore();
  const registry = new MetricsRegistry();

  const origin = `http://127.0.0.1:${String(site.port)}`;

  // Two queries carry the fixture's pages; the rest answer with nothing, which is
  // also a shape the loop has to survive.
  const plan: readonly (readonly SearchHit[])[] = [
    [
      hitAt(0, `${origin}${RETRIEVAL_ROUTES.primary}`),
      hitAt(1, `${origin}${RETRIEVAL_ROUTES.repost}`),
      hitAt(2, `${origin}/r/gone`),
    ],
    [
      hitAt(0, `${origin}${RETRIEVAL_ROUTES.other}`),
      // The same page again, in a spelling the canonical form folds away.
      hitAt(1, `${origin}${RETRIEVAL_ROUTES.primary}?utm_source=digest`),
    ],
  ];

  let asked = 0;

  const deps: RetrieveDeps = {
    rewriter: createDeterministicRewriter(),
    search: {
      search: (): Promise<Result<readonly SearchHit[], AppError>> => {
        const hits = plan[asked] ?? [];
        asked += 1;

        return Promise.resolve(ok(hits));
      },
    },
    resolve,
    fetcher: fetcher === undefined ? polite : fetcher(polite),
    extractor: createReadabilityExtractor(),
    store,
    clock,
    hash: sha256Hex,
    metrics: createRetrievalMetrics(registry),
  };

  return {
    site,
    store,
    registry,
    deps,
    origin,
    searched: () => asked,
    close: () => site.close(),
  };
}

describe("retrieving one question", () => {
  it(
    "returns evidence, documents and skips from a question and a recorded source",
    async () => {
      const rig = await harness();

      try {
        const run = await retrieve("what did node 22 change about sqlite storage", undefined, rig.deps);

        assert.equal(run.ok, true, run.ok ? "" : `${run.error.code}: ${run.error.message}`);
        if (!run.ok) {
          return;
        }

        const { value } = run;

        assert.equal(value.queries.length >= 5, true, "the rewrite fanned out");
        assert.equal(value.queries.length <= 8, true);
        assert.equal(rig.searched(), value.queries.length, "every sub-query was searched");

        // Three URLs became documents; the repost and the 404 did not.
        const urls = value.documents.map((document) => document.url);
        assert.equal(urls.length, 2);
        assert.equal(urls.some((url) => url.endsWith(RETRIEVAL_ROUTES.primary)), true);
        assert.equal(urls.some((url) => url.endsWith(RETRIEVAL_ROUTES.other)), true);

        assert.equal(value.evidence.length >= 4, true, "both articles were quoted");

        // Every quote is anchored in the text of the document it claims.
        for (const evidence of value.evidence) {
          const document = rig.store.getDocument(evidence.documentId);

          assert.equal(document.ok, true);
          if (document.ok) {
            assert.equal(isAnchored(document.value.text, evidence.offset, evidence.quote), true);
          }
        }

        // Every skip says which code and which reason, and never both empty.
        for (const skip of value.skips) {
          assert.equal(skip.reason.length > 0, true);
          assert.equal(skip.code === null || skip.code.startsWith("E_"), true);
          assert.equal(skip.url.startsWith("http"), true);
        }

        const nearDuplicate = value.skips.filter((skip) => skip.reason === "near_duplicate");
        assert.equal(nearDuplicate.length, 1, "the repost was dropped, once");
        assert.equal(nearDuplicate[0]?.url.endsWith(RETRIEVAL_ROUTES.repost), true);
        assert.match(nearDuplicate[0]?.detail ?? "", /same article as/u);

        // The repost is not in the store at all: one article, one evidence set.
        const repost = rig.store.findDocumentByUrl(`${rig.origin}${RETRIEVAL_ROUTES.repost}`);

        assert.equal(repost.ok && repost.value === null, true, "a dropped page is never stored");

        const gone = value.skips.filter((skip) => skip.url.endsWith("/r/gone"));
        assert.equal(gone.length, 1);
        assert.equal(gone[0]?.code, "E_FETCH_FAILED");
        assert.equal(gone[0]?.reason, "http_error");

        // The metrics saw the run: queries, bytes and the two evidence counts.
        const exposition = rig.registry.render();

        assert.match(exposition, /msa_source_hit_total\{outcome="hit"\}/u);
        assert.match(exposition, /msa_fetch_bytes_total\{kind="page"\}/u);
        assert.match(exposition, /msa_evidence_count\{kind="kept"\}/u);
        assert.match(exposition, /msa_evidence_count\{kind="near_duplicate"\}/u);
      } finally {
        await rig.close();
      }
    },
    30_000,
  );

  it(
    "cancels with E_CANCELLED, leaves no request in flight and stores nothing",
    async () => {
      const controller = new AbortController();
      const rig = await harness((inner) => ({
        fetch: async (target, signal) => {
          const page = await inner.fetch(target, signal);
          controller.abort();

          return page;
        },
      }));

      try {
        const run = await retrieve(
          "what did node 22 change about sqlite storage",
          undefined,
          rig.deps,
          { signal: controller.signal },
        );

        assert.equal(run.ok, false);
        if (!run.ok) {
          assert.equal(run.error.code, "E_CANCELLED");
        }

        // robots.txt plus one page: the second candidate never dialled.
        const requests = rig.site.requests().length;

        assert.equal(requests, 2, `expected robots.txt and one page, saw ${String(requests)}`);

        await new Promise<void>((resolve) => {
          setTimeout(resolve, 100);
        });

        assert.equal(rig.site.requests().length, requests, "a request was still in flight");

        for (const route of [RETRIEVAL_ROUTES.primary, RETRIEVAL_ROUTES.repost]) {
          const stored = rig.store.findDocumentByUrl(`${rig.origin}${route}`);

          assert.equal(stored.ok && stored.value === null, true, `${route} was half-stored`);
        }
      } finally {
        await rig.close();
      }
    },
    30_000,
  );
});

describe("retrieving on the plan's queries", () => {
  /**
   * A harness that says which query it was asked, and a rewriter that counts its
   * own use: the whole claim of the ticket is "the plan's queries are used and the
   * rewriter is not consulted", so both have to be observable from outside.
   */
  async function planHarness(): Promise<{
    readonly rig: Harness;
    readonly asked: string[];
    rewrites(): number;
    close(): Promise<void>;
  }> {
    const rig = await harness();
    const asked: string[] = [];
    let rewrites = 0;

    const search = rig.deps.search;

    return {
      rig: {
        ...rig,
        deps: {
          ...rig.deps,
          rewriter: {
            rewrite: (question) => {
              rewrites += 1;

              return createDeterministicRewriter().rewrite(question);
            },
          },
          search: {
            search: (query, options) => {
              asked.push(query);

              return search.search(query, options);
            },
          },
        },
      },
      asked,
      rewrites: () => rewrites,
      close: () => rig.close(),
    };
  }

  it(
    "searches the queries it was given, in order, and never asks the rewriter",
    async () => {
      const planned = await planHarness();

      try {
        // A plan's queries are not a rewrite of the question: no angle is derived
        // from it, and the first one is deliberately not the bare subject.
        const queries = ["sqlite fts5 bm25 ranking", "sqlite fts5 phrase offset"] as const;
        const run = await retrieve(
          "how does sqlite fts5 rank a match",
          queries,
          planned.rig.deps,
        );

        assert.equal(run.ok, true, run.ok ? "" : `${run.error.code}: ${run.error.message}`);
        if (!run.ok) {
          return;
        }

        assert.deepEqual(run.value.queries, queries, "the plan's queries are the ones reported");
        assert.deepEqual(planned.asked, queries, "and the ones searched, in that order");
        assert.equal(planned.rewrites(), 0, "the rewriter was not consulted at all");
      } finally {
        await planned.close();
      }
    },
    30_000,
  );

  it(
    "falls back to the rewriter when there are no queries to follow",
    async () => {
      for (const absent of [undefined, [] as readonly string[]]) {
        const planned = await planHarness();

        try {
          const run = await retrieve("what did node 22 change about sqlite storage", absent, planned.rig.deps);

          assert.equal(run.ok, true, run.ok ? "" : `${run.error.code}: ${run.error.message}`);
          if (!run.ok) {
            return;
          }

          const expected = createDeterministicRewriter().rewrite("what did node 22 change about sqlite storage");

          assert.equal(expected.ok, true);
          if (expected.ok) {
            assert.deepEqual(run.value.queries, expected.value, "the rewrite is the S1 behaviour");
            assert.deepEqual(planned.asked, expected.value, "and it was searched the same way");
          }
          assert.equal(planned.rewrites(), 1, `the rewriter ran once for ${JSON.stringify(absent)}`);
        } finally {
          await planned.close();
        }
      }
    },
    30_000,
  );
});
