import { describe, expect, it } from "vitest";

import {
  DEFAULT_BRAVE_TIMEOUT_MS,
  MAX_BRAVE_LIMIT,
  createBraveSearchPort,
} from "../src/adapters/search/brave-search.js";
import type { JsonFetch, JsonRequest } from "../src/adapters/search/brave-search.js";
import type { AppError, AppErrorCode } from "../src/domain/errors.js";
import type { Result } from "../src/domain/result.js";
import type { SearchHit } from "../src/domain/search-hit.js";
import { recorded, replay } from "./support/brave-cassette.js";

/**
 * The mapping from a provider's answer to `SearchHit`, asserted against recorded
 * bodies. Every case here is one the adapter has to get right before a run can
 * trust its own search results: what a hit is, what a missing date means, and
 * which failures are which code.
 */

const KEY = "brave-test-key";

function port(json: JsonFetch, options: { timeoutMs?: number } = {}) {
  return createBraveSearchPort({ apiKey: KEY, json, ...options });
}

type Outcome = Result<readonly SearchHit[], AppError>;

function expectHits(result: Outcome): readonly SearchHit[] {
  if (!result.ok) {
    throw new Error(`expected hits, got ${result.error.code}: ${result.error.message}`);
  }

  return result.value;
}

function expectError(result: Outcome, code: AppErrorCode): AppError {
  if (result.ok) {
    throw new Error(`expected ${code}, got ${String(result.value.length)} hits`);
  }

  expect(result.error.code).toBe(code);

  return result.error;
}

describe("brave search adapter", () => {
  it("maps a recorded response to one hit per result, in the provider's order", async () => {
    const cassette = replay(recorded("web-search"));
    const hits = expectHits(await port(cassette.json).search("node 22 sqlite"));

    expect(hits.map((hit) => hit.url)).toEqual([
      "https://nodejs.org/docs/latest-v22.x/api/sqlite.html",
      "https://blog.example.dev/node-22-sqlite/",
      "https://www.npmjs.com/package/better-sqlite3",
    ]);
    expect(hits[0]?.title).toBe("Node.js v22.5.0 Documentation — node:sqlite");
    expect(hits[0]?.snippet).toContain("add-on for working with SQLite databases");
  });

  it("turns a page_age into epoch milliseconds and leaves an absent date null", async () => {
    const body = recorded("web-search") as {
      web: { results: { page_age?: string }[] };
    };
    const hits = expectHits(await port(replay(body).json).search("node 22 sqlite"));

    // Computed from the recording itself: a page_age without an offset is local
    // time, so a literal epoch would only hold in one timezone.
    expect(hits[0]?.publishedAt).toBe(Date.parse(body.web.results[0]?.page_age ?? ""));
    expect(hits[1]?.publishedAt).toBe(Date.parse(body.web.results[1]?.page_age ?? ""));
    expect(hits[2]?.publishedAt).toBeNull();
  });

  it("sends the key, an accept header and the query to the endpoint", async () => {
    const cassette = replay(recorded("web-search"));
    await port(cassette.json).search("node 22 sqlite", { limit: 3 });

    const [sent] = cassette.requests;
    expect(sent).toBeDefined();

    const url = new URL((sent as JsonRequest).url);
    expect(url.origin + url.pathname).toBe("https://api.search.brave.com/res/v1/web/search");
    expect(url.searchParams.get("q")).toBe("node 22 sqlite");
    expect(url.searchParams.get("count")).toBe("3");
    expect((sent as JsonRequest).headers["x-subscription-token"]).toBe(KEY);
    expect((sent as JsonRequest).headers["accept"]).toBe("application/json");
  });

  it("clamps the count it asks for to the provider's ceiling and floor", async () => {
    const high = replay(recorded("web-search"));
    await port(high.json).search("q", { limit: MAX_BRAVE_LIMIT + 500 });
    await port(high.json).search("q", { limit: 0 });

    const counts = high.requests.map((request) => new URL(request.url).searchParams.get("count"));
    expect(counts).toEqual([String(MAX_BRAVE_LIMIT), "1"]);
  });

  it("reads an answer with no results as an empty search, not a failure", async () => {
    const hits = expectHits(await port(replay(recorded("no-results")).json).search("nothing matches"));

    expect(hits).toEqual([]);
  });

  it("reports a 429 as a quota failure, keeping the body out of the message", async () => {
    const error = expectError(
      await port(replay(recorded("quota"), 429).json).search("node 22 sqlite"),
      "E_SEARCH_QUOTA",
    );

    expect(error.details?.["status"]).toBe("429");
    expect(error.message).not.toContain(KEY);
  });

  it("reports any other refusal as a failed search", async () => {
    const error = expectError(
      await port(replay(recorded("quota"), 503).json).search("node 22 sqlite"),
      "E_SEARCH_FAILED",
    );

    expect(error.details?.["status"]).toBe("503");
  });

  it("reports a body that is not JSON as a failed search", async () => {
    const error = expectError(await port(replay(undefined).json).search("q"), "E_SEARCH_FAILED");

    expect(error.details?.["reason"]).toBe("http_error");
  });

  it("keeps the hits it can read and drops a result it cannot", async () => {
    const body = {
      type: "search",
      web: {
        results: [
          { title: "No url here", description: "unusable" },
          { url: "https://example.test/ok", title: "Usable" },
        ],
      },
    };

    const hits = expectHits(await port(replay(body).json).search("q"));

    expect(hits).toHaveLength(1);
    expect(hits[0]?.url).toBe("https://example.test/ok");
    // A hit the provider described in no words is still a hit.
    expect(hits[0]?.snippet).toBe("");
  });

  it("turns a transport that throws into a failed search", async () => {
    const error = expectError(
      await port(() => Promise.reject(new Error("socket hang up"))).search("q"),
      "E_SEARCH_FAILED",
    );

    expect(error.message).toContain("socket hang up");
  });

  it("gives up on a provider that does not answer inside the deadline", async () => {
    const hanging: JsonFetch = (request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });

    const started = Date.now();
    const error = expectError(await port(hanging, { timeoutMs: 20 }).search("q"), "E_SEARCH_TIMEOUT");

    expect(error.details?.["timeout_ms"]).toBe("20");
    expect(Date.now() - started).toBeLessThan(DEFAULT_BRAVE_TIMEOUT_MS);
  });

  it("does not call the provider when the caller already stopped", async () => {
    const cassette = replay(recorded("web-search"));
    const error = expectError(
      await port(cassette.json).search("q", { signal: AbortSignal.abort() }),
      "E_CANCELLED",
    );

    expect(error.details?.["reason"]).toBe("cancelled");
    expect(cassette.requests).toHaveLength(0);
  });

  it("carries a 429's Retry-After as milliseconds, and caps what it believes", async () => {
    const throttled = replay(recorded("quota"), 429, { "retry-after": "30" });
    const error = expectError(await port(throttled.json).search("q"), "E_SEARCH_QUOTA");

    expect(error.details?.["retryAfterMs"]).toBe("30000");

    // Half a minute is readable; an hour is not a wait, it is a refusal, so the
    // header is bounded at a minute and the scheduler will decline any of those.
    const long = replay(recorded("quota"), 429, { "retry-after": "3600" });
    const capped = expectError(await port(long.json).search("q"), "E_SEARCH_QUOTA");

    expect(capped.details?.["retryAfterMs"]).toBe("60000");
  });

  it("ignores a Retry-After that is not whole seconds or HTTP-date shaped", async () => {
    for (const header of ["1.5", "Wed, 21 Oct 2015 07:28:00 GMT", "-3"]) {
      const refused = replay(recorded("quota"), 503, { "retry-after": header });
      const error = expectError(await port(refused.json).search("q"), "E_SEARCH_FAILED");

      expect(error.details?.["retryAfterMs"]).toBeUndefined();
    }
  });

  it("says which source and endpoint it is, so a run can keep a circuit per source", () => {
    const adapter = createBraveSearchPort({
      apiKey: KEY,
      endpoint: "https://proxy.example/v1/web/search",
      json: replay(recorded("web-search")).json,
    });

    expect(adapter.identity).toEqual({
      source: "brave",
      endpoint: "https://proxy.example/v1/web/search",
    });
  });
});
