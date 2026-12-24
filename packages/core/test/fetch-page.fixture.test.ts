import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { DEFAULT_FETCH_POLICY, fetchPage } from "../src/application/fetch-page.js";
import { createHttpFetchPort } from "./support/http-fetch-port.js";
import { startFixtureSite } from "./support/fixture-site.js";
import type { FixtureSite } from "./support/fixture-site.js";
import type { FetchHarness } from "./support/fetch-contract.js";
import { FIXTURE, HUGE_DECODED_BYTES, describeFetchContract } from "./support/fetch-contract.js";
import type { FetchTarget } from "../src/ports/fetch.js";

/**
 * The same contract, over a real socket to a local `node:http` site: real
 * decompression, a real deadline, a connection that has to be let go of.
 */

function targetFor(site: FixtureSite, path: string): FetchTarget {
  return {
    url: `http://127.0.0.1:${String(site.port)}${path}`,
    scheme: "http",
    host: "127.0.0.1",
    port: site.port,
    addresses: ["127.0.0.1"],
  };
}

async function createHarness(): Promise<FetchHarness> {
  const site = await startFixtureSite();
  const port = createHttpFetchPort();

  return {
    port,
    target: (path) => targetFor(site, path),
    pulled: () => port.pulled(),
    discarded: () => port.discarded(),
    close: () => site.close(),
  };
}

describeFetchContract("local node:http site", createHarness);

describe("the site's own work", () => {
  // Twenty seconds, the same budget the contract suite gives this page: pushing
  // 48 MB through a socket while the rest of the suite runs on a shared CI
  // machine is slow, and the asserts are about bytes, not about the clock.
  it("is cut off well before the page would have been 48 MB", async () => {
    const site = await startFixtureSite();
    const port = createHttpFetchPort();

    try {
      const result = await fetchPage(port, targetFor(site, FIXTURE.huge));

      assert.equal(result.ok, false, "a bomb is not a page");
      assert.ok(
        port.pulled() <= DEFAULT_FETCH_POLICY.maxBytes + 1024 * 1024,
        `the reader pulled ${String(port.pulled())} bytes`,
      );
      assert.ok(
        site.written() < HUGE_DECODED_BYTES / 2,
        `the server was allowed to push only ${String(site.written())} of ${String(HUGE_DECODED_BYTES)} bytes`,
      );
    } finally {
      await site.close();
    }
  }, 90_000);

  it("is released when the reader stops, instead of being left talking", async () => {
    const site = await startFixtureSite();
    const port = createHttpFetchPort();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60);

    try {
      const result = await fetchPage(port, targetFor(site, FIXTURE.slow), {
        signal: controller.signal,
      });

      assert.equal(result.ok, false);
      assert.equal(result.ok ? "" : result.error.code, "E_CANCELLED");
      assert.equal(port.discarded(), 1, "the open connection was released");
    } finally {
      clearTimeout(timer);
      await site.close();
    }
  });
});
