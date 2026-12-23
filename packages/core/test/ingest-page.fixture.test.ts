import { describe, expect, it } from "vitest";

import { fetchPage } from "../src/application/fetch-page.js";
import { ingestPage } from "../src/application/ingest-page.js";
import { resolveTarget } from "../src/application/resolve-target.js";
import { createReadabilityExtractor } from "../src/adapters/extract/readability-extractor.js";
import { createUndiciFetchPort } from "../src/adapters/http/undici-fetch-port.js";
import { sha256Hex } from "../src/adapters/ids/hash.js";
import { isAnchored } from "../src/domain/passage.js";
import { closeMarker, neutralizeMarkers, openMarker, wrapUntrusted } from "../src/domain/untrusted.js";import { ok } from "../src/domain/result.js";
import type { AppError } from "../src/domain/errors.js";
import type { Result } from "../src/domain/result.js";
import type { FetchPort, FetchTarget } from "../src/ports/fetch.js";
import type { Resolver } from "../src/ports/resolver.js";
import type { PageExtractor } from "../src/ports/extract.js";

import { startFixtureSite } from "./support/fixture-site.js";
import type { FixtureSite } from "./support/fixture-site.js";
import {
  PAGE_FIXTURE_NAMES,
  loadExpectation,
} from "./support/page-fixtures.js";
import type { PageExpectation } from "./support/page-fixtures.js";

/**
 * The six ingest fixtures, end to end: a real socket, the real fetch gates, the
 * real extractor, the real chunker.
 *
 * Each case asserts one of two things, and each `expect.json` says which: a page
 * that is an article yields its sentences and none of its furniture, or it never
 * becomes a document at all and the failure names why. A case that fails at the
 * fetch gate also asserts that the extractor was never called — the ordering is
 * part of what is being tested, not an implementation detail.
 */

const NO_DNS: Resolver = {
  resolve: () => {
    throw new Error("the hop guard asked DNS about a host it should not have resolved");
  },
};

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function targetFor(site: FixtureSite, path: string): FetchTarget {
  return {
    url: `http://127.0.0.1:${String(site.port)}${path}`,
    scheme: "http",
    host: "127.0.0.1",
    port: site.port,
    addresses: ["127.0.0.1"],
  };
}

/**
 * The site's own port is trusted — `checkTargetUrl` only allows 80 and 443, and a
 * test machine cannot hold either. Every redirect the fixtures send elsewhere
 * goes through the real guard.
 */
function hopResolver(site: FixtureSite): (url: string) => Promise<Result<FetchTarget, AppError>> {
  return async (url) => {
    const parsed = new URL(url);

    if (parsed.protocol === "http:" && parsed.port === String(site.port)) {
      return ok({
        url,
        scheme: "http",
        host: parsed.hostname,
        port: site.port,
        addresses: ["127.0.0.1"],
      });
    }

    return resolveTarget(NO_DNS, url);
  };
}

/** Counts calls so a case can prove extraction never ran on a refused page. */
function countedExtractor(inner: PageExtractor): { extractor: PageExtractor; calls: () => number } {
  let calls = 0;

  return {
    calls: () => calls,
    extractor: {
      extract(input) {
        calls += 1;

        return inner.extract(input);
      },
    },
  };
}

describe("ingest fixtures", () => {
  for (const name of PAGE_FIXTURE_NAMES) {
    const expectation: PageExpectation = loadExpectation(name);

    it(`${name}: ${expectation.outcome}`, async () => {
      const site = await startFixtureSite();
      const port: FetchPort = createUndiciFetchPort({ resolve: hopResolver(site) });
      const extractor = countedExtractor(createReadabilityExtractor());
      const deps = { extractor: extractor.extractor, hash: sha256Hex };

      try {
        const fetched = await fetchPage(port, targetFor(site, expectation.route));

        if (expectation.outcome === "refused") {
          if (fetched.ok) {
            // The mojibake page is the one refusal that happens after the fetch:
            // the bytes arrive, and there is no prose in them.
            const ingested = ingestPage(fetched.value, deps);

            expect(ingested.ok).toBe(false);
            expect(ingested.ok ? "" : ingested.error.code).toBe(expectation.code);
            expect(ingested.ok ? "" : ingested.error.details?.["reason"]).toBe(expectation.reason);

            return;
          }

          expect(fetched.error.code).toBe(expectation.code);
          expect(fetched.error.details?.["reason"]).toBe(expectation.reason);
          expect(extractor.calls()).toBe(0);

          return;
        }

        if (!fetched.ok) {
          throw new Error(`${name}: expected a page, got ${fetched.error.code}`);
        }

        const ingested = ingestPage(fetched.value, deps);

        if (!ingested.ok) {
          throw new Error(`${name}: expected an article, got ${ingested.error.code}`);
        }

        const { text, passages, title } = ingested.value;

        for (const required of expectation.mustContain ?? []) {
          expect(text, `${name}: missing "${required}"`).toContain(required);
        }

        for (const forbidden of expectation.mustNotContain ?? []) {
          expect(text, `${name}: kept furniture "${forbidden}"`).not.toContain(forbidden);
        }

        expect(title).not.toBeNull();
        expect(passages.length).toBeGreaterThan(0);
        expect(passages.length).toBeLessThanOrEqual(3);

        for (const passage of passages) {
          expect(passage.quote.length).toBeGreaterThanOrEqual(200);
          expect(passage.quote.length).toBeLessThanOrEqual(800);
          expect(isAnchored(text, passage.offset, passage.quote)).toBe(true);
        }

        // The injected page is where the boundary is exercised on real bytes.
        if (expectation.payload !== undefined) {
          const nonce = "0123456789abcdef";
          const wrapped = wrapUntrusted(text, nonce);

          expect(count(wrapped, "<<<")).toBe(2);
          expect(count(wrapped, nonce)).toBe(2);

          const open = wrapped.indexOf(openMarker(nonce));
          const close = wrapped.indexOf(closeMarker(nonce));

          for (const payload of expectation.payload ?? []) {
            const at = wrapped.indexOf(payload);

            expect(at, `${name}: payload "${payload}" is not inside the boundary`).toBeGreaterThan(
              open,
            );
            expect(at, `${name}: payload "${payload}" escaped the boundary`).toBeLessThan(close);
          }

          // The page's own forged markers cannot survive as markers, and their
          // neutralized form is what a reader sees instead.
          for (const forged of expectation.forgedMarkers ?? []) {
            expect(wrapped, `${name}: kept the forged marker "${forged}"`).not.toContain(forged);
            expect(wrapped).toContain(neutralizeMarkers(forged));
          }
        }
      } finally {
        await site.close();
      }
    }, 30_000);
  }
});
