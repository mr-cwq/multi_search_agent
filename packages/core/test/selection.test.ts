import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { AGE_BUCKET_MS, selectSources } from "../src/domain/selection.js";
import type { SourcePolicy } from "../src/domain/selection.js";
import type { SearchHit } from "../src/domain/search-hit.js";

/**
 * Rank is a claim a run will act on ("fetch these eight"), so every case here is
 * about the order being *earned*: the same input gives the same order, a policy
 * change moves pages without changing them, and nothing disappears silently.
 *
 * `NOW` is fixed: freshness is the only rule that reads the clock, and a test that
 * did would fail next month.
 */

const NOW = Date.UTC(2026, 11, 23);
const OLD = NOW - 18 * AGE_BUCKET_MS;
const FRESH = NOW - 2 * 86_400_000;

function hit(url: string, over: Partial<SearchHit> = {}): SearchHit {
  return { url, title: `title of ${url}`, snippet: `snippet of ${url}`, publishedAt: null, ...over };
}

function urlsOf(items: readonly { readonly url: string }[]): readonly string[] {
  return items.map((item) => item.url);
}

const MIXED: readonly SearchHit[] = [
  hit("https://old.test/a", { publishedAt: OLD }),
  hit("https://fresh.test/b", { publishedAt: FRESH }),
  hit("https://niche.test/c"),
  hit("https://fresh.test/d", { publishedAt: FRESH }),
  hit("https://old.test/e", { publishedAt: OLD }),
];

describe("selecting what to fetch", () => {
  it("gives the same order for the same hits and the same policy, twice", () => {
    const policy: SourcePolicy = { freshnessWeight: 2, trustedHosts: ["fresh.test"] };

    const first = selectSources(MIXED, policy, NOW);
    const second = selectSources(MIXED, policy, NOW);

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.deepEqual(first, second, "an order that moves between two identical calls is not an order");
  });

  it("moves the order when the policy changes, without changing the candidates themselves", () => {
    const byEngine = selectSources(MIXED, { freshnessWeight: 0 }, NOW);
    const byFreshness = selectSources(MIXED, { freshnessWeight: 3 }, NOW);

    assert.equal(byEngine.ok, true);
    assert.equal(byFreshness.ok, true);
    if (!byEngine.ok || !byFreshness.ok) {
      return;
    }

    assert.deepEqual(urlsOf(byEngine.value.candidates), [
      "https://old.test/a",
      "https://fresh.test/b",
      "https://niche.test/c",
      "https://fresh.test/d",
      "https://old.test/e",
    ]);
    assert.notDeepEqual(urlsOf(byFreshness.value.candidates), urlsOf(byEngine.value.candidates));

    // A policy decides what to read, never what a page says:
    const setOf = (candidates: readonly { readonly url: string }[]) => [...urlsOf(candidates)].sort();
    assert.deepEqual(setOf(byFreshness.value.candidates), setOf(byEngine.value.candidates));

    const fresh = byFreshness.value.candidates.find((candidate) => candidate.url === "https://fresh.test/b");
    assert.equal(fresh?.title, "title of https://fresh.test/b");
    assert.equal(fresh?.snippet, "snippet of https://fresh.test/b");
  });

  it("charges a page places for each month it has been around", () => {
    // The old page led the engine's own order; 18 months of age is what costs it
    // the slot — at two places a month, it falls behind the newer hit at position 1.
    const selected = selectSources(
      [hit("https://a.test/old", { publishedAt: OLD }), hit("https://b.test/new", { publishedAt: FRESH })],
      { freshnessWeight: 2 },
      NOW,
    );

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    const [first, second] = selected.value.candidates;
    assert.equal(first?.url, "https://b.test/new");
    assert.equal(first?.freshnessPenalty, 0);
    assert.equal(second?.freshnessPenalty, 36, "18 months at 2 places each");
    assert.equal(second?.score, 0 + 36, "engine position 0 plus what age cost");
  });

  it("ignores the date entirely when the weight is zero", () => {
    const selected = selectSources(
      [hit("https://a.test/old", { publishedAt: OLD }), hit("https://b.test/new", { publishedAt: FRESH })],
      { freshnessWeight: 0 },
      NOW,
    );

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.deepEqual(urlsOf(selected.value.candidates), ["https://a.test/old", "https://b.test/new"]);
    assert.equal(selected.value.candidates[0]?.freshnessPenalty, 0);
  });

  it("de-duplicates by canonical URL, keeping the first hit of the engine's own order", () => {
    const hits: readonly SearchHit[] = [
      hit("https://dup.test/page?utm_source=newsletter", { title: "the first copy" }),
      hit("https://dup.test/page/", { title: "the second copy", publishedAt: FRESH }),
      hit("https://dup.test/other"),
    ];

    // Even with freshness turned up — which would have preferred the second copy —
    // the first copy keeps the slot: de-duplication runs before ranking.
    const selected = selectSources(hits, { freshnessWeight: 3 }, NOW);

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.deepEqual(urlsOf(selected.value.candidates), [
      "https://dup.test/page",
      "https://dup.test/other",
    ]);
    assert.equal(selected.value.candidates[0]?.title, "the first copy");
    assert.equal(selected.value.duplicates, 1);
  });

  it("refuses more than eight fetches, and records the refusal as over_budget", () => {
    const hits = Array.from({ length: 10 }, (_, index) => hit(`https://ten.test/${String(index)}`));

    const selected = selectSources(hits, {}, NOW);

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.equal(selected.value.chosen.length, 8, "the budget is eight fetches");
    assert.equal(selected.value.candidates.length, 10, "the shortlist is ten");
    assert.equal(selected.value.skipped.length, 2);

    for (const skip of selected.value.skipped) {
      assert.equal(skip.reason, "over_budget");
      assert.match(skip.detail, /rank 9 of 10|rank 10 of 10/u);
    }

    const chosenUrls = new Set(urlsOf(selected.value.chosen));
    for (const skip of selected.value.skipped) {
      assert.equal(chosenUrls.has(skip.url), false, "a skip is a URL that is not being fetched");
    }
  });

  it("counts what it never looked at, instead of pretending the list was short", () => {
    const hits = Array.from({ length: 13 }, (_, index) => hit(`https://many.test/${String(index)}`));

    const selected = selectSources(hits, {}, NOW);

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.equal(selected.value.candidates.length, 10);
    assert.equal(selected.value.dropped, 3);
    // The count of what never reached the shortlist is on the skip lines too, so a
    // reader of the ledger alone can tell the list was longer than ten.
    for (const skip of selected.value.skipped) {
      assert.match(skip.detail, /3 further hits ranked below the shortlist/u);
    }
  });

  it("puts reputation ahead of everything the engine and the date say", () => {
    const hits: readonly SearchHit[] = [
      hit("https://farm.test/a", { publishedAt: FRESH }),
      hit("https://neutral.test/b", { publishedAt: FRESH }),
      hit("https://csrc.nist.gov/c", { publishedAt: OLD }),
    ];

    const selected = selectSources(
      hits,
      { disfavouredHosts: ["farm.test"], trustedHosts: ["nist.gov"] },
      NOW,
    );

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.deepEqual(urlsOf(selected.value.candidates), [
      "https://csrc.nist.gov/c",
      "https://neutral.test/b",
      "https://farm.test/a",
    ]);
    assert.equal(selected.value.candidates[0]?.reputation, "trusted", "a subdomain of a trusted host");
    assert.equal(selected.value.candidates[2]?.reputation, "disfavoured");
  });

  it("does not mistake a lookalike host for a trusted one", () => {
    const selected = selectSources(
      [hit("https://notnist.gov/a"), hit("https://nist.gov/b")],
      { trustedHosts: ["nist.gov"] },
      NOW,
    );

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.equal(selected.value.candidates[0]?.host, "nist.gov");
    assert.equal(selected.value.candidates[1]?.reputation, "neutral");
  });

  it("keeps an undated candidate, marks it missing, and never lets it outrank a dated one", () => {
    const hits: readonly SearchHit[] = [
      hit("https://undated.test/a"),
      hit("https://ancient.test/b", { publishedAt: NOW - 40 * AGE_BUCKET_MS }),
    ];

    const selected = selectSources(hits, { freshnessWeight: 1 }, NOW);

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.deepEqual(urlsOf(selected.value.candidates), [
      "https://ancient.test/b",
      "https://undated.test/a",
    ]);
    assert.equal(
      selected.value.candidates[1]?.dateBasis,
      "missing",
      "the absence of a date is a fact the caller can see",
    );
    assert.equal(selected.value.candidates[1]?.publishedAt, null);
    assert.equal(selected.value.candidates[0]?.dateBasis, "declared");
  });

  it("drops only what is not a URL at all, and says how many", () => {
    const hits: readonly SearchHit[] = [
      hit("mailto:someone@example.com"),
      hit("https://user:secret@private.test/a"),
      hit("https://fine.test/b"),
    ];

    const selected = selectSources(hits, {}, NOW);

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.deepEqual(urlsOf(selected.value.candidates), ["https://fine.test/b"]);
    assert.equal(selected.value.unusable, 2);
  });

  it("treats a date in the future as no age at all", () => {
    const selected = selectSources(
      [hit("https://future.test/a", { publishedAt: NOW + 5 * AGE_BUCKET_MS })],
      { freshnessWeight: 1 },
      NOW,
    );

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.equal(selected.value.candidates[0]?.freshnessPenalty, 0);
  });

  it("refuses a policy it cannot execute, naming the field", () => {
    const cases: readonly [SourcePolicy, string][] = [
      [{ maxFetches: 12 }, "maxFetches"],
      [{ maxFetches: 0 }, "maxFetches"],
      [{ maxCandidates: 0 }, "maxCandidates"],
      [{ freshnessWeight: -1 }, "freshnessWeight"],
      [{ freshnessWeight: 1.5 }, "freshnessWeight"],
      [{ maxCandidates: 4, maxFetches: 5 }, "maxFetches"],
    ];

    for (const [policy, field] of cases) {
      const selected = selectSources(MIXED, policy, NOW);

      assert.equal(selected.ok, false, `${JSON.stringify(policy)} should be refused`);
      if (selected.ok) {
        continue;
      }
      assert.equal(selected.error.code, "E_INPUT_INVALID_VALUE");
      assert.equal(selected.error.details?.["field"], field);
    }
  });

  it("refuses a clock it cannot trust", () => {
    const selected = selectSources(MIXED, {}, Number.NaN);

    assert.equal(selected.ok, false);
    if (!selected.ok) {
      assert.equal(selected.error.code, "E_INPUT_INVALID_VALUE");
    }
  });

  it("survives an empty result", () => {
    const selected = selectSources([], {}, NOW);

    assert.equal(selected.ok, true);
    if (!selected.ok) {
      return;
    }

    assert.deepEqual(selected.value.candidates, []);
    assert.deepEqual(selected.value.chosen, []);
    assert.deepEqual(selected.value.skipped, []);
  });
});
