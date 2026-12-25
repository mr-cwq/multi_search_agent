import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CONFIG_DEFAULTS,
  DEFAULT_BRAVE_ENDPOINT,
  createFixtureSearchPort,
  createSearchFromConfig,
  loadConfig,
} from "@msa/core";
import type { JsonFetch, SearchPort } from "@msa/core";

/**
 * The config-swap step of `gate:s4`, second half: which source a run searches is
 * `config.searchSource`, and nothing above the port knows the difference.
 *
 * The caller in this file is deliberately ignorant — it takes a `SearchPort` and
 * asks it a question. That is the whole claim S4-09 makes: changing the source is a
 * config edit, and the code that searches does not move.
 */

const QUERY = "fts5 ranking";
const RECORDED_URL = `${DEFAULT_BRAVE_ENDPOINT}?q=fts5+ranking&count=10`;

/** Brave's answer, in the shape the recorded cassette holds: the body, not the hits. */
const BRAVE_BODY = {
  web: {
    results: [
      {
        url: "https://example.test/doc/1",
        title: "How FTS5 ranks",
        description: "bm25 by default, a column weight can change which match wins",
        page_age: "2026-01-02T03:04:05Z",
      },
    ],
  },
};

/** The caller's code: one port, one query, no knowledge of a provider. */
async function ask(port: SearchPort): Promise<unknown> {
  return port.search(QUERY);
}

let cassetteDir: string;

beforeEach(async () => {
  cassetteDir = await mkdtemp(join(tmpdir(), "msa-fixture-"));

  // The recorded form, exactly as `msa eval record` writes it: the provider's body
  // per exchange, keyed by the URL it was asked at.
  await mkdir(cassetteDir, { recursive: true });
  await writeFile(
    join(cassetteDir, "search.json"),
    `${JSON.stringify(
      {
        question: "how does fts5 rank documents",
        recordedAt: 1_766_402_000_000,
        exchanges: [{ url: RECORDED_URL, status: 200, body: BRAVE_BODY }],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
});

afterEach(async () => {
  await rm(cassetteDir, { recursive: true, force: true });
});

describe("one call, two configs", () => {
  it("answers the same question from the provider and from a recorded cassette", async () => {
    const asked: string[] = [];
    const transport: JsonFetch = (request) => {
      asked.push(request.url);

      return Promise.resolve({ status: 200, body: BRAVE_BODY });
    };

    const viaBrave = createSearchFromConfig({ ...CONFIG_DEFAULTS, apiKey: "test-key" }, { json: transport });
    const viaFixture = createSearchFromConfig({
      ...CONFIG_DEFAULTS,
      searchSource: "fixture",
      searchFixture: cassetteDir,
    });

    expect(viaBrave.ok).toBe(true);
    expect(viaFixture.ok).toBe(true);
    if (!viaBrave.ok || !viaFixture.ok) {
      return;
    }

    const fromProvider = await ask(viaBrave.value);
    const fromCassette = await ask(viaFixture.value);

    // The same hits, because the same adapter parsed the same body: the swap is
    // which body arrives, not which mapping runs.
    expect(fromCassette).toEqual(fromProvider);
    // And the fixture side never dialled: one call reached the transport, the other
    // read a file.
    expect(asked).toEqual([RECORDED_URL]);
  });

  it("names the source on the port, so a circuit is kept per source", () => {
    const brave = createSearchFromConfig({ ...CONFIG_DEFAULTS, apiKey: "test-key" });
    const fixture = createSearchFromConfig({
      ...CONFIG_DEFAULTS,
      searchSource: "fixture",
      searchFixture: cassetteDir,
    });

    expect(brave.ok && brave.value.identity?.source).toBe("brave");
    expect(fixture.ok && fixture.value.identity?.source).toBe("fixture");
  });
});

describe("the config a swap is written in", () => {
  it("defaults to the provider, and takes the cassette directory from the environment", () => {
    expect(CONFIG_DEFAULTS.searchSource).toBe("brave");

    const loaded = loadConfig({ flags: {}, env: { MSA_SEARCH_FIXTURE: cassetteDir }, file: null });

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }

    expect(loaded.value.searchSource).toBe("brave");
    expect(loaded.value.searchFixture).toBe(cassetteDir);
  });

  it("reads the source from the config file, which is what a swap is", () => {
    const loaded = loadConfig({
      flags: {},
      env: {},
      file: {
        path: "msa.config.json",
        text: JSON.stringify({ configVersion: 1, searchSource: "fixture" }),
      },
    });

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }

    expect(loaded.value.searchSource).toBe("fixture");
  });

  it("refuses an unknown source instead of quietly searching the provider", () => {
    const loaded = loadConfig({
      flags: {},
      env: {},
      file: {
        path: "msa.config.json",
        text: JSON.stringify({ configVersion: 1, searchSource: "bravee" }),
      },
    });

    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }

    expect(loaded.error.code).toBe("E_INPUT_INVALID_VALUE");
    // Both the field and the closed set: a typo has to be fixable from the message.
    expect(loaded.error.message).toContain("searchSource");
    expect(loaded.error.message).toContain('"brave"');
    expect(loaded.error.message).toContain('"fixture"');
  });

  it("asks for the cassette directory when the source is the fixture", () => {
    const missing = createSearchFromConfig({ ...CONFIG_DEFAULTS, searchSource: "fixture", searchFixture: null });

    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }

    expect(missing.error.code).toBe("E_INPUT_INVALID");
    expect(missing.error.message).toContain("MSA_SEARCH_FIXTURE");
  });
});

describe("a cassette that is already there", () => {
  it("replays the eval corpus's own recording, unchanged", async () => {
    // The point of AC3: the fixture source reads the directory `msa eval record`
    // wrote, so the corpus that already exists is usable as-is — no second format,
    // no re-recording, no copying it somewhere the port prefers.
    const recorded = fileURLToPath(new URL("../eval/cassettes/q01-fts5-ranking", import.meta.url));
    const port = createFixtureSearchPort({ dir: recorded });

    const answer = await port.search("sqlite fts5 bm25 ranking");

    expect(answer.ok).toBe(true);
    if (!answer.ok) {
      return;
    }

    expect(answer.value.length).toBeGreaterThan(0);
    // Provider bodies read out of a recorded exchange and mapped into hits: the same
    // adapter the provider branch runs, not a hand-built list. The URLs are the
    // authored corpus's own (`http://corpus.eval/...`, served by the recorded
    // bodies), which is the point — the port does not care whose address space the
    // recording describes.
    expect(answer.value[0]?.url).toMatch(/^https?:\/\//u);
    expect(answer.value[0]?.title).not.toBe("");
    expect(port.identity?.source).toBe("fixture");
  });
});

describe("a fixture cassette that is not there", () => {
  it("answers a query with a failed result instead of throwing", async () => {
    const port = createFixtureSearchPort({ dir: join(cassetteDir, "nowhere") });

    const answer = await port.search(QUERY);

    expect(answer.ok).toBe(false);
    if (answer.ok) {
      return;
    }

    // A missing recording is a query that failed, which is a `Result` like any other:
    // the port contract has no throw in it.
    expect(answer.error.code).toBe("E_STORE_NOT_FOUND");
  });
});
