import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, it } from "vitest";

import { createUndiciFetchPort } from "../src/adapters/http/undici-fetch-port.js";
import { sha256Hex } from "../src/adapters/ids/hash.js";
import { createMemoryEvidenceStore } from "../src/adapters/memory/evidence-store.js";
import { createDeterministicRewriter } from "../src/adapters/rewrite/deterministic.js";
import { createReadabilityExtractor } from "../src/adapters/extract/readability-extractor.js";
import {
  CASSETTE_API_KEY,
  createCassetteSearchPort,
  recordingJsonFetch,
  replayJsonFetch,
} from "../src/adapters/cassette/transports.js";
import { openCassetteStore, pageFileName } from "../src/adapters/cassette/store.js";
import { createBraveSearchPort } from "../src/adapters/search/brave-search.js";
import type { JsonFetch, JsonRequest } from "../src/adapters/search/brave-search.js";
import {
  REPLAY_ADDRESS,
  createCassetteCollector,
  expectedRunOf,
  recordRetrieval,
  recordingFetcher,
  replayFetcher,
  replayResolve,
} from "../src/application/cassette.js";
import type { Cassette } from "../src/application/cassette.js";
import { fetchPage } from "../src/application/fetch-page.js";
import { retrieve } from "../src/application/retrieve.js";
import type { RetrieveDeps } from "../src/application/retrieve.js";

import { createFakeClock } from "./support/fake-clock.js";
import { startFixtureSite } from "./support/fixture-site.js";
import { hopResolver } from "./support/loopback.js";
import { RETRIEVAL_ROUTES } from "./support/retrieval-pages.js";

/**
 * A cassette: written, read back, and replayed.
 *
 * The point of the type is that a replay is not a second implementation. So the
 * cases here go through the same `retrieve`, the same Brave adapter, the same
 * extractor and the same store as production, and the only swapped parts are the
 * two that touch the outside world — which is exactly what a cassette replaces.
 */

const PAGE_URL = "http://corpus.test/p/one";
const OTHER_URL = "http://corpus.test/p/two";
/** A signal nothing ever aborts: these transports answer or fail on their own. */
const SIGNAL = new AbortController().signal;

function cassetteOf(pages: Cassette["pages"], exchanges: Cassette["exchanges"] = []): Cassette {
  return {
    question: "how does fts5 rank",
    recordedAt: 1_766_400_000_000,
    exchanges,
    pages,
    missing: [],
  };
}

const PAGE = {
  url: PAGE_URL,
  status: 200,
  mediaType: "text/html",
  charset: "utf-8",
  html: "<html><body><article><p>bm25 weighs columns</p></article></body></html>",
  bytes: 61,
} as const;

describe("a cassette on disk", () => {
  it("round-trips through four files a person can read", () => {
    const dir = mkdtempSync(join(tmpdir(), "msa-cassette-"));

    try {
      const expected = { documents: [PAGE_URL], evidence: [{ url: PAGE_URL, offset: 4, quoteHash: "ab" }] };

      openCassetteStore(dir).save(cassetteOf([PAGE]), expected);

      for (const name of ["search.json", "pages.json", "expected.json"]) {
        assert.equal(existsSync(join(dir, name)), true, `${name} was not written`);
      }

      assert.equal(existsSync(join(dir, "pages", pageFileName(PAGE_URL))), true);

      // Named by the URL's digest, so a renamed question cannot orphan a page.
      assert.match(pageFileName(PAGE_URL), /^[0-9a-f]{64}\.html\.gz$/u);

      const loaded = openCassetteStore(dir).load();

      assert.equal(loaded.ok, true);
      if (!loaded.ok) {
        return;
      }

      assert.equal(loaded.value.question, "how does fts5 rank");
      assert.equal(loaded.value.recordedAt, 1_766_400_000_000);
      assert.equal(loaded.value.pages.length, 1);
      assert.equal(loaded.value.pages[0]?.html, PAGE.html);
      assert.equal(loaded.value.missing.length, 0);

      const expectation = openCassetteStore(dir).loadExpected();

      assert.equal(expectation.ok, true);
      if (expectation.ok) {
        assert.deepEqual(expectation.value, expected);
      }

      // The manifest is JSON with the page's shape spelled out, not a blob.
      const manifest = JSON.parse(readFileSync(join(dir, "pages.json"), "utf8")) as {
        pages: { file: string; bytes: number }[];
      };

      assert.equal(manifest.pages[0]?.bytes, 61);
      assert.equal(manifest.pages[0]?.file, pageFileName(PAGE_URL));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads a manifest entry whose page file is gone as missing, not as a failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "msa-cassette-"));

    try {
      openCassetteStore(dir).save(
        cassetteOf([
          PAGE,
          { ...PAGE, url: OTHER_URL, html: "<html><body><article><p>wal</p></article></body></html>" },
        ]),
        { documents: [], evidence: [] },
      );

      rmSync(join(dir, "pages", pageFileName(OTHER_URL)));

      const loaded = openCassetteStore(dir).load();

      assert.equal(loaded.ok, true);
      if (!loaded.ok) {
        return;
      }

      assert.equal(loaded.value.pages.length, 1);
      assert.deepEqual(loaded.value.missing, [OTHER_URL]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a directory that is not a cassette", () => {
    const dir = mkdtempSync(join(tmpdir(), "msa-cassette-"));

    try {
      const loaded = openCassetteStore(dir).load();

      assert.equal(loaded.ok, false);
      if (!loaded.ok) {
        assert.equal(loaded.error.code, "E_STORE_NOT_FOUND");
        assert.equal(loaded.error.details?.["path"], join(dir, "search.json"));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the replay ports", () => {
  it("hands back the recorded bytes, and a reason for anything not recorded", async () => {
    const fetcher = replayFetcher(cassetteOf([PAGE]));

    const hit = await fetcher.fetch({
      url: PAGE_URL,
      scheme: "http",
      host: "corpus.test",
      port: 80,
      addresses: [REPLAY_ADDRESS],
    });

    assert.equal(hit.ok, true);
    if (hit.ok) {
      // Raw HTML, not extracted text: the extractor still runs on a replay.
      assert.equal(hit.value.text, PAGE.html);
      assert.equal(hit.value.bytes, 61);
      assert.equal(hit.value.mediaType, "text/html");
    }

    const miss = await fetcher.fetch({
      url: "http://corpus.test/p/absent",
      scheme: "http",
      host: "corpus.test",
      port: 80,
      addresses: [REPLAY_ADDRESS],
    });

    assert.equal(miss.ok, false);
    if (!miss.ok) {
      assert.equal(miss.error.code, "E_FETCH_FAILED");
      assert.equal(miss.error.details?.["reason"], "cassette_miss");
      assert.equal(miss.error.details?.["target"], "http://corpus.test/p/absent");
    }
  });

  it("resolves a recorded URL to a documentation address without asking anyone", async () => {
    const resolve = replayResolve();

    const whatever = await resolve("http://corpus.eval/p/one");

    assert.equal(whatever.ok, true);
    if (whatever.ok) {
      assert.deepEqual(whatever.value.addresses, [REPLAY_ADDRESS]);
      assert.equal(whatever.value.port, 80);
      assert.equal(whatever.value.scheme, "http");
    }

    const secure = await resolve("https://corpus.eval:8443/p/one?x=1");

    assert.equal(secure.ok, true);
    if (secure.ok) {
      assert.equal(secure.value.port, 8443);
      assert.equal(secure.value.scheme, "https");
    }

    for (const bad of ["file:///etc/passwd", "not a url"]) {
      const refused = await resolve(bad);

      assert.equal(refused.ok, false, bad);
      if (!refused.ok) {
        assert.equal(refused.error.code, "E_INPUT_INVALID_VALUE");
      }
    }
  });

  it("replays the provider's body into the same adapter that recorded it", async () => {
    const body = {
      web: {
        results: [
          {
            url: PAGE_URL,
            title: "FTS5 ranking",
            description: "bm25 and column weights",
            page_age: "2026-12-01T00:00:00Z",
          },
        ],
      },
    };

    const inner: JsonFetch = (request: JsonRequest) =>
      Promise.resolve({ status: 200, body: { ...body, echoed: request.url } });

    const collector = createCassetteCollector();
    const recorder = recordingJsonFetch(inner, collector);

    const recorded = await recorder({ url: "https://api.test/search?q=x", headers: {}, signal: SIGNAL });

    assert.equal(recorded.status, 200);
    assert.equal(collector.exchanges.length, 1);
    assert.equal(collector.exchanges[0]?.url, "https://api.test/search?q=x");
    assert.deepEqual(collector.exchanges[0]?.body, recorded.body);

    const replay = replayJsonFetch(cassetteOf([], collector.exchanges));
    const again = await replay({ url: "https://api.test/search?q=x", headers: {}, signal: SIGNAL });

    assert.deepEqual(again.body, recorded.body);

    // The adapter maps the same bytes to the same hits, which is what makes this
    // a test of Brave's field names rather than of a hand-built hit. The URL the
    // adapter builds is recorded as-is, so the tape is keyed by what the port
    // actually asks for rather than by a URL this test made up.
    const live = createBraveSearchPort({ apiKey: CASSETTE_API_KEY, json: recorder });

    const fromLive = await live.search("how does fts5 rank");

    assert.equal(fromLive.ok, true, fromLive.ok ? "" : `${fromLive.error.code}: ${fromLive.error.message}`);

    const replayed = createCassetteSearchPort(cassetteOf([], collector.exchanges));
    const fromTape = await replayed.search("how does fts5 rank");

    assert.equal(fromTape.ok, true, fromTape.ok ? "" : `${fromTape.error.code}: ${fromTape.error.message}`);
    if (fromLive.ok && fromTape.ok) {
      assert.deepEqual(fromTape.value, fromLive.value);
      assert.equal(fromTape.value[0]?.url, PAGE_URL);
      assert.equal(fromTape.value[0]?.publishedAt, Date.parse("2026-12-01T00:00:00Z"));
    }
  });

  it("records only the pages the gates accepted", async () => {
    const collector = createCassetteCollector();
    // The inner fetcher is itself a replay of one page, so the miss path is real:
    // a refused fetch must leave no entry behind, or the cassette would record
    // this run's policy instead of the world.
    const tee = recordingFetcher(replayFetcher(cassetteOf([PAGE])), collector);
    const target = {
      url: PAGE_URL,
      scheme: "http" as const,
      host: "corpus.test",
      port: 80,
      addresses: [REPLAY_ADDRESS],
    };

    const hit = await tee.fetch(target, undefined);
    const miss = await tee.fetch({ ...target, url: "http://corpus.test/p/absent" }, undefined);

    assert.equal(hit.ok, true);
    assert.equal(miss.ok, false);
    assert.equal(collector.pages.length, 1);
    assert.equal(collector.pages[0]?.url, PAGE_URL);
    assert.equal(collector.pages[0]?.html, PAGE.html);
  });

  it("turns an unrecorded exchange into a failed search, not an empty one", async () => {
    const port = createCassetteSearchPort(cassetteOf([]));
    const result = await port.search("a query nobody recorded");

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "E_SEARCH_FAILED");
      assert.match(result.error.message, /the transport threw/u);
      assert.match(result.error.message, /recorded no exchange/u);
    }
  });
});

describe("recording and replaying one question", () => {
  it(
    "reproduces the same evidence from a cassette of the same run",
    async () => {
      const site = await startFixtureSite();
      const dir = mkdtempSync(join(tmpdir(), "msa-cassette-"));

      try {
        const origin = `http://127.0.0.1:${String(site.port)}`;
        const pageUrl = `${origin}${RETRIEVAL_ROUTES.primary}`;
        const clock = createFakeClock();
        const resolve = hopResolver(site);
        const port = createUndiciFetchPort({ resolve });
        const collector = createCassetteCollector();

        const braveBody = {
          web: {
            results: [
              { url: pageUrl, title: "sqlite storage", description: "what node 22 changed" },
            ],
          },
        };

        const deps: RetrieveDeps = {
          rewriter: createDeterministicRewriter(),
          search: createBraveSearchPort({
            apiKey: CASSETTE_API_KEY,
            json: recordingJsonFetch(
              (): Promise<{ status: number; body: unknown }> =>
                Promise.resolve({ status: 200, body: braveBody }),
              collector,
            ),
          }),
          resolve,
          // No tee here: `recordRetrieval` wraps the fetcher it is handed, so
          // wrapping it twice would record every page twice.
          fetcher: {
            fetch: (target, signal) =>
              fetchPage(port, target, signal === undefined ? {} : { signal }),
          },
          extractor: createReadabilityExtractor(),
          store: createMemoryEvidenceStore(),
          clock,
          hash: sha256Hex,
        };

        const recorded = await recordRetrieval("what did node 22 change about sqlite storage", undefined, deps, collector);

        assert.equal(recorded.ok, true, recorded.ok ? "" : `${recorded.error.code}: ${recorded.error.message}`);
        if (!recorded.ok) {
          return;
        }

        const { cassette, retrieval } = recorded.value;

        assert.equal(
          cassette.pages.length,
          1,
          `one page passed the gates, saw ${cassette.pages.map((page) => `${page.url} ${String(page.bytes)}`).join(" | ")}`,
        );
        assert.equal(cassette.pages[0]?.html.includes("<html"), true, "the raw HTML was kept");
        assert.equal(cassette.exchanges.length, retrieval.queries.length, "every query was recorded");
        assert.equal(retrieval.fetches.attempted, 1);
        assert.equal(retrieval.fetches.succeeded, 1);

        const expected = expectedRunOf(retrieval, sha256Hex);

        assert.equal(expected.documents.length, 1);
        assert.equal(expected.evidence.length > 0, true);
        assert.equal(
          expected.evidence.every((evidence) => /^[0-9a-f]{64}$/u.test(evidence.quoteHash)),
          true,
          "a quote is compared by digest, not by text",
        );

        openCassetteStore(dir).save(cassette, expected);

        // Replay: the same question, the same pipeline, none of the same sockets.
        const loaded = openCassetteStore(dir).load();

        assert.equal(loaded.ok, true);
        if (!loaded.ok) {
          return;
        }

        const replayDeps: RetrieveDeps = {
          ...deps,
          search: createCassetteSearchPort(loaded.value),
          resolve: replayResolve(),
          fetcher: replayFetcher(loaded.value),
          clock: { now: () => loaded.value.recordedAt, sleep: () => Promise.resolve(false) },
        };

        const replayed = await retrieve("what did node 22 change about sqlite storage", undefined, replayDeps);

        assert.equal(replayed.ok, true, replayed.ok ? "" : `${replayed.error.code}: ${replayed.error.message}`);
        if (!replayed.ok) {
          return;
        }

        const digest = (run: typeof retrieval): readonly string[] =>
          expectedRunOf(run, sha256Hex)
            .evidence.map((evidence) => `${evidence.url}|${String(evidence.offset)}|${evidence.quoteHash}`)
            .sort();

        assert.deepEqual(digest(replayed.value), digest(retrieval));
        assert.deepEqual(
          replayed.value.documents.map((document) => document.url).sort(),
          expected.documents.slice().sort(),
        );
        assert.equal(replayed.value.fetches.succeeded, 1, "the cassette answered the fetch");
      } finally {
        await site.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    "records a plan's queries, so the plan replays without a rewriter",
    async () => {
      const site = await startFixtureSite();
      const dir = mkdtempSync(join(tmpdir(), "msa-cassette-plan-"));

      try {
        const origin = `http://127.0.0.1:${String(site.port)}`;
        const pageUrl = `${origin}${RETRIEVAL_ROUTES.primary}`;
        const resolve = hopResolver(site);
        const port = createUndiciFetchPort({ resolve });
        const collector = createCassetteCollector();
        const braveBody = {
          web: {
            results: [
              { url: pageUrl, title: "sqlite storage", description: "what node 22 changed" },
            ],
          },
        };
        const deps: RetrieveDeps = {
          rewriter: createDeterministicRewriter(),
          search: createBraveSearchPort({
            apiKey: CASSETTE_API_KEY,
            json: recordingJsonFetch(
              (): Promise<{ status: number; body: unknown }> =>
                Promise.resolve({ status: 200, body: braveBody }),
              collector,
            ),
          }),
          resolve,
          fetcher: {
            fetch: (target, signal) =>
              fetchPage(port, target, signal === undefined ? {} : { signal }),
          },
          extractor: createReadabilityExtractor(),
          store: createMemoryEvidenceStore(),
          clock: createFakeClock(),
          hash: sha256Hex,
        };

        // Two queries, neither of them a rewrite of the question: if the recorder
        // ever falls back to the rewriter, this cassette stops being replayable.
        const queries = ["node sqlite storage", "sqlite storage benchmarks"] as const;
        const recorded = await recordRetrieval(
          "what did node 22 change about sqlite storage",
          queries,
          deps,
          collector,
        );

        assert.equal(recorded.ok, true, recorded.ok ? "" : `${recorded.error.code}: ${recorded.error.message}`);
        if (!recorded.ok) {
          return;
        }

        const { cassette } = recorded.value;

        assert.deepEqual(recorded.value.retrieval.queries, queries);
        assert.equal(cassette.exchanges.length, queries.length, "one exchange per planned query");

        const asked = cassette.exchanges.map((exchange) => new URL(exchange.url).searchParams.get("q"));

        assert.deepEqual(asked, queries, "the plan's queries are what the cassette is keyed by");

        openCassetteStore(dir).save(cassette, expectedRunOf(recorded.value.retrieval, sha256Hex));

        const loaded = openCassetteStore(dir).load();

        assert.equal(loaded.ok, true);
        if (!loaded.ok) {
          return;
        }

        const replayed = await retrieve(
          "what did node 22 change about sqlite storage",
          queries,
          {
            rewriter: {
              rewrite: () => {
                throw new Error("a plan replays without a rewriter");
              },
            },
            search: createCassetteSearchPort(loaded.value),
            resolve: replayResolve(),
            fetcher: replayFetcher(loaded.value),
            extractor: createReadabilityExtractor(),
            store: createMemoryEvidenceStore(),
            clock: { now: () => loaded.value.recordedAt, sleep: () => Promise.resolve(false) },
            hash: sha256Hex,
          },
        );

        assert.equal(replayed.ok, true, replayed.ok ? "" : `${replayed.error.code}: ${replayed.error.message}`);
        if (!replayed.ok) {
          return;
        }

        assert.deepEqual(replayed.value.queries, queries);
        assert.equal(replayed.value.evidence.length, recorded.value.retrieval.evidence.length);
      } finally {
        await site.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
