import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createPoliteFetcher } from "../src/application/polite-fetch.js";
import { resolveTarget } from "../src/application/resolve-target.js";
import { createRobotsPolicy } from "../src/application/robots-policy.js";
import { DEFAULT_USER_AGENT, createUndiciFetchPort } from "../src/adapters/http/undici-fetch-port.js";
import { createRobotsParser } from "../src/adapters/http/robots-parser.js";
import { createSystemClock } from "../src/adapters/time/clock.js";
import { fetchSkipOf } from "../src/domain/fetch-skip.js";
import { ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { AppError } from "../src/domain/errors.js";
import type { FetchTarget } from "../src/ports/fetch.js";
import type { Resolver } from "../src/ports/resolver.js";

import { FIXTURE } from "./support/fetch-contract.js";
import { startFixtureSite } from "./support/fixture-site.js";
import type { FixtureSite } from "./support/fixture-site.js";

/**
 * The politeness gate over a real socket, by a real clock.
 *
 * Two claims can only be made here: that a Disallow'd host is never asked (the
 * site's own counters, not the gate's), and that the observed overlap and gaps
 * at the other end match what the gate intended. A fake clock proves the
 * arithmetic; only this proves the arithmetic reached the wire.
 */

const HOSTS = ["a.test", "b.test", "c.test", "d.test", "e.test", "f.test", "g.test", "h.test"];

/** The fixture hosts are the only names this suite vouches for; a real DNS query is a bug. */
const NO_DNS: Resolver = {
  resolve: () => {
    throw new Error("the guard asked DNS about a host this test should not resolve");
  },
};

/**
 * The fixture's own port on loopback, for whatever name the test asks by, and
 * the *real* guard for everything else — which is how a redirect to
 * `169.254.169.254` gets refused by the code under test instead of by the stub.
 */
function resolverFor(site: FixtureSite) {
  return (url: string): Promise<Result<FetchTarget, AppError>> => {
    const parsed = new URL(url);

    if (parsed.port === String(site.port)) {
      return Promise.resolve(
        ok({
          url,
          scheme: "http",
          host: parsed.hostname,
          port: site.port,
          addresses: ["127.0.0.1"],
        }),
      );
    }

    return resolveTarget(NO_DNS, url);
  };
}

function targetFor(site: FixtureSite, path: string, host: string): FetchTarget {
  return { url: `http://${host}:${String(site.port)}${path}`, scheme: "http", host, port: site.port, addresses: ["127.0.0.1"] };
}

function gateFor(site: FixtureSite, policy?: Parameters<typeof createPoliteFetcher>[0]["policy"]) {
  const clock = createSystemClock();
  const port = createUndiciFetchPort({ resolve: resolverFor(site) });
  const robots = createRobotsPolicy({
    port,
    resolve: resolverFor(site),
    parser: createRobotsParser(),
    clock,
    userAgent: DEFAULT_USER_AGENT,
  });
  const fetcher = createPoliteFetcher({
    port,
    robots,
    clock,
    fetchPolicy: { timeoutMs: 5000 },
    ...(policy === undefined ? {} : { policy }),
  });

  return { fetcher, robots, port };
}

describe("a host that says no", () => {
  it("is never asked for a page, and every URL becomes a robots skip", async () => {
    const site = await startFixtureSite();

    try {
      site.setRobots(`a.test:${String(site.port)}`, "User-agent: *\nDisallow: /\n");
      const { fetcher } = gateFor(site);

      const results = [];

      for (const path of ["/one", "/two", "/three"]) {
        results.push(await fetcher.fetch(targetFor(site, path, "a.test")));
      }

      const pages = site.requests().filter((request) => request.path !== "/robots.txt");

      assert.deepEqual(pages, [], "not one page was requested");
      assert.equal(site.requests().length, 1, "only the robots.txt, once");

      for (const result of results) {
        assert.equal(result.ok, false);
        assert.equal(result.ok ? "" : fetchSkipOf(result.error)?.reason, "robots_disallowed");
      }
    } finally {
      await site.close();
    }
  });

  it("cannot make itself readable by redirecting robots.txt into a private network", async () => {
    const site = await startFixtureSite();

    try {
      site.redirectRobots(`a.test:${String(site.port)}`, "http://169.254.169.254/latest/meta-data/");
      const { fetcher, robots } = gateFor(site);

      const first = await fetcher.fetch(targetFor(site, FIXTURE.page, "a.test"));
      const second = await fetcher.fetch(targetFor(site, FIXTURE.page, "a.test"));

      assert.equal(first.ok, false);
      assert.equal(first.ok ? "" : first.error.details?.["reason"], "metadata_address");
      assert.equal(second.ok, false, "the refusal was not cached as permission");
      assert.deepEqual(robots.remembered(), []);
      assert.equal(robots.fetched(), 2, "each attempt asked again, and was refused again");

      const pages = site.requests().filter((request) => request.path !== "/robots.txt");

      assert.deepEqual(pages, [], "the metadata redirect never became a page fetch");
    } finally {
      await site.close();
    }
  });
});

describe("what the site sees", () => {
  it("never overlaps two requests to one host, keeps them 300 ms apart, and stays under six sockets", async () => {
    const site = await startFixtureSite();

    try {
      const { fetcher, robots } = gateFor(site);
      // Three real routes: the point is pacing, so every request must succeed.
      const paths = [FIXTURE.page, FIXTURE.gbk, FIXTURE.big5];

      const results = await Promise.all(
        HOSTS.flatMap((host) => paths.map((path) => fetcher.fetch(targetFor(site, path, host)))),
      );

      assert.equal(results.every((page) => page.ok), true, "every page arrived");
      assert.equal(fetcher.started(), HOSTS.length * paths.length);
      assert.equal(robots.fetched(), HOSTS.length, "one robots.txt per host, then the cache");

      const peak = site.peak();

      assert.equal(peak.total <= 6, true, `at most six sockets, saw ${String(peak.total)}`);

      for (const host of HOSTS) {
        const key = `${host}:${String(site.port)}`;
        const arrivals = site
          .requests()
          .filter((request) => request.host === key)
          .map((request) => request.at)
          .sort((left, right) => left - right);

        assert.equal(peak.byHost[key] ?? 0, 1, `${host} was asked one request at a time`);
        assert.equal(arrivals.length, paths.length + 1, `${host}: robots.txt plus three pages`);

        for (let index = 1; index < arrivals.length; index += 1) {
          const gap = (arrivals[index] ?? 0) - (arrivals[index - 1] ?? 0);

          assert.equal(gap >= 300, true, `${host} gap ${String(index)} was ${String(gap)}ms`);
        }
      }
    } finally {
      await site.close();
    }
  }, 30_000);
});
