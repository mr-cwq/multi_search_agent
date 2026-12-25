import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, it } from "vitest";

import { DEFAULT_BRAVE_ENDPOINT, createCassetteCollector } from "../src/index.js";
import { CONFIG_DEFAULTS } from "../src/contracts/config.js";
import { createFixtureSearchPort } from "../src/adapters/search/fixture-search.js";
import { createSearchFromConfig } from "../src/adapters/wiring/search.js";

/**
 * The search-source registry, at the seam that decides which port a config buys.
 *
 * `configswap/` proves the claim this ticket makes — one test, two configs, the
 * caller unmoved. This file proves the table underneath it: each source gets the
 * port it needs and refuses to be built without it. They are different questions,
 * so they are different suites; the pair is what makes "configured, not coded"
 * true rather than merely demonstrated once.
 */

const QUERY = "sqlite fts5 bm25 ranking";
const RECORDED_URL = `${DEFAULT_BRAVE_ENDPOINT}?q=sqlite+fts5+bm25+ranking&count=10`;

const BRAVE_BODY = {
  web: {
    results: [
      {
        url: "https://example.test/doc/1",
        title: "How FTS5 ranks",
        description: "bm25 by default",
        page_age: "2026-01-02T03:04:05Z",
      },
    ],
  },
};

let cassetteDir: string;

beforeEach(async () => {
  cassetteDir = await mkdtemp(join(tmpdir(), "msa-source-"));
  await mkdir(cassetteDir, { recursive: true });
  await writeFile(
    join(cassetteDir, "search.json"),
    `${JSON.stringify({
      question: "how does sqlite fts5 rank a match",
      recordedAt: 1_766_402_000_000,
      exchanges: [{ url: RECORDED_URL, status: 200, body: BRAVE_BODY }],
    })}\n`,
    "utf8",
  );
});

afterEach(async () => {
  await rm(cassetteDir, { recursive: true, force: true });
});

describe("the search-source registry", () => {
  it("builds the provider port for the default source, and dials through the transport it was given", async () => {
    const asked: string[] = [];
    const built = createSearchFromConfig({ ...CONFIG_DEFAULTS, apiKey: "test-key" }, {
      json: (request) => {
        asked.push(request.url);

        return Promise.resolve({ status: 200, body: BRAVE_BODY });
      },
    });

    assert.equal(built.ok, true);
    if (!built.ok) {
      return;
    }

    assert.equal(built.value.identity?.source, "brave");

    const hits = await built.value.search(QUERY);

    assert.equal(hits.ok, true);
    if (!hits.ok) {
      return;
    }

    assert.equal(hits.value.length, 1);
    assert.equal(asked.length, 1);
  });

  it("refuses the provider without a key, naming the variable rather than dialling", () => {
    const built = createSearchFromConfig({ ...CONFIG_DEFAULTS, apiKey: null });

    assert.equal(built.ok, false);
    if (built.ok) {
      return;
    }

    assert.equal(built.error.code, "E_INPUT_INVALID");
    assert.match(built.error.message, /MSA_API_KEY/u);
  });

  it("tees provider exchanges into a cassette when a collector is given", async () => {
    const collector = createCassetteCollector();
    const built = createSearchFromConfig(
      { ...CONFIG_DEFAULTS, apiKey: "test-key" },
      { json: () => Promise.resolve({ status: 200, body: BRAVE_BODY }), collector },
    );

    assert.equal(built.ok, true);
    if (!built.ok) {
      return;
    }

    await built.value.search(QUERY);

    // The recording is the transport's, not the adapter's: what lands in the
    // cassette is the provider body a replay will hand back to this same adapter.
    assert.equal(collector.exchanges.length, 1);
    assert.equal(collector.exchanges[0]?.url, RECORDED_URL);
  });

  it("builds the fixture port from the cassette directory, without a key", async () => {
    const built = createSearchFromConfig({
      ...CONFIG_DEFAULTS,
      apiKey: null,
      searchSource: "fixture",
      searchFixture: cassetteDir,
    });

    assert.equal(built.ok, true);
    if (!built.ok) {
      return;
    }

    assert.equal(built.value.identity?.source, "fixture");

    const hits = await built.value.search(QUERY);

    assert.equal(hits.ok, true);
    if (!hits.ok) {
      return;
    }

    assert.equal(hits.value[0]?.url, "https://example.test/doc/1");
  });

  it("refuses the fixture without a directory, naming the variable", () => {
    const built = createSearchFromConfig({ ...CONFIG_DEFAULTS, searchSource: "fixture", searchFixture: null });

    assert.equal(built.ok, false);
    if (built.ok) {
      return;
    }

    assert.equal(built.error.code, "E_INPUT_INVALID");
    assert.match(built.error.message, /MSA_SEARCH_FIXTURE/u);
  });
});

describe("the fixture port", () => {
  it("reads its directory on the first query, not at construction", async () => {
    // A port is built from config before any work starts; a directory that is not
    // there yet is a query that failed, not a process that cannot start.
    const port = createFixtureSearchPort({ dir: join(cassetteDir, "absent") });

    // Constructing it asked for nothing — the identity is available immediately.
    assert.equal(port.identity?.source, "fixture");

    const hits = await port.search(QUERY);

    assert.equal(hits.ok, false);
    if (hits.ok) {
      return;
    }

    assert.equal(hits.error.code, "E_STORE_NOT_FOUND");
  });

  it("keeps the endpoint it was told to claim, so a circuit stays per source", () => {
    const port = createFixtureSearchPort({ dir: cassetteDir, endpoint: "https://mirror.test/search" });

    assert.equal(port.identity?.endpoint, "https://mirror.test/search");
  });
});
