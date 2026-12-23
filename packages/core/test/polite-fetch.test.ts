import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createPoliteFetcher } from "../src/application/polite-fetch.js";
import { createRobotsPolicy } from "../src/application/robots-policy.js";
import type { AppError } from "../src/domain/errors.js";
import { fetchSkipOf } from "../src/domain/fetch-skip.js";
import { ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { FetchPort, FetchResponse, FetchTarget } from "../src/ports/fetch.js";

import { createRobotsParser } from "../src/adapters/http/robots-parser.js";
import { createFakeClock } from "./support/fake-clock.js";
import { createFakeFetchPort } from "./support/fake-fetch-port.js";

/**
 * The gate's promises, as waits: 300 ms between two requests to one host, more
 * when the host asked for more, 1 s / 2 s / 4 s after failures, and never more
 * than six sockets at once.
 *
 * Everything here reads a fake clock, so a case can assert the exact number of
 * milliseconds that had to pass — not "roughly a third of a second", which is
 * all a real timer can tell you.
 */

const HOST = "127.0.0.1";
const UA = "multi-search-agent/0.1.0 (+https://github.com/mr-cwq/multi_search_agent)";

function targetFor(path: string, host = HOST): FetchTarget {
  return { url: `http://${host}${path}`, scheme: "http", host, port: 80, addresses: ["93.184.216.34"] };
}

function permissiveResolve(url: string): Promise<Result<FetchTarget, AppError>> {
  const parsed = new URL(url);

  return Promise.resolve(
    ok({ url, scheme: "http", host: parsed.hostname, port: 80, addresses: ["93.184.216.34"] }),
  );
}

const PAGE_HTML = "<html><body><p>a page</p></body></html>";

const pageScript = { kind: "page" as const, mediaType: "text/html; charset=utf-8", chunks: [Buffer.from(PAGE_HTML)] };
const robotsScript = (body: string) => ({
  kind: "page" as const,
  mediaType: "text/plain; charset=utf-8",
  chunks: [Buffer.from(body)],
});

function setup(
  scripts: Parameters<typeof createFakeFetchPort>[0],
  policy: Parameters<typeof createPoliteFetcher>[0]["policy"] = { respectRobots: false },
  warn?: (message: string, fields?: Readonly<Record<string, unknown>>) => void,
) {
  const port = createFakeFetchPort(scripts);
  const clock = createFakeClock();
  const robots = createRobotsPolicy({
    port,
    resolve: permissiveResolve,
    parser: createRobotsParser(),
    clock,
    userAgent: UA,
  });
  const fetcher = createPoliteFetcher({
    port,
    robots,
    clock,
    policy,
    ...(warn === undefined ? {} : { warn }),
  });

  return { port, clock, robots, fetcher };
}

describe("the pace it keeps", () => {
  it("leaves 300 ms between two requests to one host, and starts the first at once", async () => {
    const { fetcher, clock } = setup({ "/a": pageScript, "/b": pageScript, "/c": pageScript });

    await fetcher.fetch(targetFor("/a"));
    await fetcher.fetch(targetFor("/b"));
    await fetcher.fetch(targetFor("/c"));

    assert.deepEqual(clock.waits, [300, 300], "two gaps for three requests, none before the first");
  });

  it("waits for the host's crawl-delay when it is longer than the floor", async () => {
    const { fetcher, clock } = setup(
      {
        "/robots.txt": robotsScript("User-agent: *\nCrawl-delay: 2\nDisallow: /admin\n"),
        "/a": pageScript,
        "/b": pageScript,
      },
      { respectRobots: true },
    );

    await fetcher.fetch(targetFor("/a"));
    await fetcher.fetch(targetFor("/b"));

    // robots.txt at 0 ms, /a at 2000, /b at 4000: the file's own pace, not ours.
    assert.deepEqual(clock.waits, [2000, 2000]);
  });

  it("backsoff 1s, 2s, 4s, then 4s, and resets on one success", async () => {
    const { fetcher, clock } = setup({
      "/fail": { kind: "page", mediaType: "text/html", status: 500, chunks: [Buffer.from("no")] },
      "/ok": pageScript,
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await fetcher.fetch(targetFor("/fail"));

      assert.equal(failed.ok, false, "every failure is still a failure");
    }

    await fetcher.fetch(targetFor("/ok"));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = await fetcher.fetch(targetFor("/fail"));

      assert.equal(failed.ok, false);
    }

    assert.deepEqual(
      clock.waits,
      [1000, 2000, 4000, 4000, 4000, 300, 1000],
      "monotonic while failing; the attempt that succeeds still waits at the host's pace; then the ladder starts over",
    );
  });

  it("does not back off a host for a refusal it never asked about", async () => {
    const { fetcher, clock } = setup({
      "/robots.txt": robotsScript("User-agent: *\nDisallow: /\n"),
      "/a": pageScript,
    }, { respectRobots: true });

    const first = await fetcher.fetch(targetFor("/a"));
    const second = await fetcher.fetch(targetFor("/a"));

    assert.equal(first.ok, false);
    assert.equal(second.ok, false);
    assert.deepEqual(clock.waits, [], "a robots refusal costs no wait and no socket");
  });

  it("never lets two requests to one host overlap, even when asked at once", async () => {
    let inFlight = 0;
    let peak = 0;

    const port: FetchPort = {
      fetch: async (target): Promise<Result<FetchResponse, AppError>> => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        inFlight -= 1;

        return ok({
          url: target.url,
          status: 200,
          headers: { "content-type": "text/html" },
          body: (async function* () {
            await Promise.resolve();
            yield Buffer.from(PAGE_HTML);
          })(),
          discard: () => undefined,
        });
      },
    };
    const clock = createFakeClock();
    const robots = createRobotsPolicy({
      port,
      resolve: permissiveResolve,
      parser: createRobotsParser(),
      clock,
      userAgent: UA,
    });
    const fetcher = createPoliteFetcher({ port, robots, clock, policy: { respectRobots: false } });

    await Promise.all(
      Array.from({ length: 5 }, (_, index) => fetcher.fetch(targetFor(`/p${String(index)}`))),
    );

    assert.equal(peak, 1, "one at a time on one host");
    assert.equal(clock.waits.length, 4, "four gaps behind the first");
  });

  it("caps the whole process at six sockets, and lets the queue drain", async () => {
    let inFlight = 0;
    let peak = 0;
    const releases: (() => void)[] = [];

    const port: FetchPort = {
      fetch: async (target): Promise<Result<FetchResponse, AppError>> => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);

        await new Promise<void>((resolve) => {
          releases.push(() => {
            inFlight -= 1;
            resolve();
          });
        });

        return ok({
          url: target.url,
          status: 200,
          headers: { "content-type": "text/html" },
          body: (async function* () {
            await Promise.resolve();
            yield Buffer.from(PAGE_HTML);
          })(),
          discard: () => undefined,
        });
      },
    };
    const clock = createFakeClock();
    const robots = createRobotsPolicy({
      port,
      resolve: permissiveResolve,
      parser: createRobotsParser(),
      clock,
      userAgent: UA,
    });
    const fetcher = createPoliteFetcher({ port, robots, clock, policy: { respectRobots: false } });

    // Twelve different hosts: the per-host limit cannot be what holds them back.
    const inFlightCalls = Array.from({ length: 12 }, (_, index) =>
      fetcher.fetch(targetFor("/p", `h${String(index)}.test`)),
    );

    // Let the gate get as far as it can without any request completing.
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }

    assert.equal(peak, 6, "exactly six sockets, not one more");

    while (releases.length > 0) {
      releases.shift()?.();
      for (let turn = 0; turn < 4; turn += 1) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
    }

    const settled = await Promise.all(inFlightCalls);

    assert.equal(settled.every((page) => page.ok), true);
    assert.equal(peak, 6, "and never more than six while draining");
    assert.equal(fetcher.started(), 12);
  });
});

describe("the robots switch", () => {
  it("asks robots.txt before the page when it is on", async () => {
    const { fetcher, port } = setup({ "/robots.txt": robotsScript("User-agent: *\n"), "/a": pageScript }, { respectRobots: true });

    const page = await fetcher.fetch(targetFor("/a"));

    assert.equal(page.ok, true);
    assert.deepEqual(port.requested(), ["/robots.txt", "/a"]);
  });

  it("turns a disallowed URL into a skip reason, without asking for it", async () => {
    const { fetcher, port } = setup(
      { "/robots.txt": robotsScript("User-agent: *\nDisallow: /\n"), "/a": pageScript },
      { respectRobots: true },
    );

    const page = await fetcher.fetch(targetFor("/a"));

    assert.equal(page.ok, false);
    const skip = page.ok ? null : fetchSkipOf(page.error);

    assert.equal(skip?.reason, "robots_disallowed");
    assert.deepEqual(port.requested(), ["/robots.txt"], "the page itself was never requested");
  });

  it("says so once, at construction, when it is off — and never asks", async () => {
    const warnings: { message: string; fields?: Readonly<Record<string, unknown>> }[] = [];
    const { fetcher, port, robots } = setup(
      { "/a": pageScript, "/b": pageScript },
      { respectRobots: false },
      (message, fields) => {
        warnings.push({ message, ...(fields === undefined ? {} : { fields }) });
      },
    );

    await fetcher.fetch(targetFor("/a"));
    await fetcher.fetch(targetFor("/b"));

    assert.equal(warnings.length, 1, "one warning, not one per request");
    assert.match(warnings[0]?.message ?? "", /respectRobots is off/u);
    assert.equal(warnings[0]?.fields?.["respect_robots"], false);
    assert.equal(robots.fetched(), 0, "robots.txt was never read");
    assert.deepEqual(port.requested(), ["/a", "/b"]);
  });
});

describe("giving up", () => {
  it("stops a wait when the caller aborts, and says it was cancelled", async () => {
    const { fetcher, clock } = setup({ "/a": pageScript, "/b": pageScript });
    const controller = new AbortController();

    await fetcher.fetch(targetFor("/a"));
    controller.abort();

    const page = await fetcher.fetch(targetFor("/b"), controller.signal);

    assert.equal(page.ok, false);
    assert.equal(page.ok ? "" : page.error.code, "E_CANCELLED");
    assert.deepEqual(clock.waits, [], "an aborted caller does not wait for its turn");
  });

  it("does not open a socket for a caller who already gave up", async () => {
    const { fetcher, port } = setup({ "/a": pageScript });
    const controller = new AbortController();
    controller.abort();

    await fetcher.fetch(targetFor("/a"), controller.signal);

    assert.deepEqual(port.requested(), []);
  });

  it("cancels a request queued for a socket at once, rather than when the socket frees", async () => {
    let releaseSocket!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseSocket = resolve;
    });
    const requested: string[] = [];

    const port: FetchPort = {
      fetch: async (target): Promise<Result<FetchResponse, AppError>> => {
        requested.push(target.url);
        await held;

        return ok({
          url: target.url,
          status: 200,
          headers: { "content-type": "text/html" },
          body: (async function* () {
            await Promise.resolve();
            yield Buffer.from(PAGE_HTML);
          })(),
          discard: () => undefined,
        });
      },
    };
    const clock = createFakeClock();
    const robots = createRobotsPolicy({
      port,
      resolve: permissiveResolve,
      parser: createRobotsParser(),
      clock,
      userAgent: UA,
    });
    // One socket, so the second caller is genuinely queued behind the first.
    const fetcher = createPoliteFetcher({ port, robots, clock, policy: { respectRobots: false, maxConcurrent: 1 } });

    const drain = async (): Promise<void> => {
      for (let turn = 0; turn < 8; turn += 1) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
    };

    const first = fetcher.fetch(targetFor("/a", "a.test"));
    await drain();

    const controller = new AbortController();
    const queued = fetcher.fetch(targetFor("/b", "b.test"), controller.signal);
    await drain();

    controller.abort();
    const cancelledPage = await queued;

    assert.equal(cancelledPage.ok, false);
    assert.equal(cancelledPage.ok ? "" : cancelledPage.error.code, "E_CANCELLED");
    assert.deepEqual(requested, ["http://a.test/a"], "the queued caller never opened a socket");

    releaseSocket();
    assert.equal((await first).ok, true, "and the socket it never held still works for its owner");
    assert.equal(fetcher.started(), 1);
  });
});

