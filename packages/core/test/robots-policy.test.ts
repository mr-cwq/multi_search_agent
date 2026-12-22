import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createRobotsPolicy, robotsSkipError } from "../src/application/robots-policy.js";
import { appError } from "../src/domain/errors.js";
import type { AppError } from "../src/domain/errors.js";
import { err, ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { FetchTarget } from "../src/ports/fetch.js";
import type { RobotsParser } from "../src/ports/robots.js";

import { createRobotsParser } from "../src/adapters/http/robots-parser.js";
import { createFakeFetchPort } from "./support/fake-fetch-port.js";
import { createFakeClock } from "./support/fake-clock.js";

/**
 * The robots policy: what it decides, and — more importantly — what it refuses
 * to remember.
 *
 * The parser here is the real `robots-parser` adapter, so `Disallow: /` in a
 * case means what it means on the wire. The socket is the scripted fake, which
 * is why `resolve` is injected: `checkTargetUrl` only lets 80 and 443 through,
 * so a fixture site on an ephemeral port has to be vouched for by the test.
 */

const HOST = "127.0.0.1";
const UA = "multi-search-agent/0.1.0 (+https://github.com/mr-cwq/multi_search_agent)";

function targetFor(path: string, host = HOST): FetchTarget {
  return {
    url: `http://${host}${path}`,
    scheme: "http",
    host,
    port: 80,
    addresses: ["93.184.216.34"],
  };
}

/** Resolves every host as a public address, the way a real DNS answer would. */
function permissiveResolve(url: string): Promise<Result<FetchTarget, AppError>> {
  const parsed = new URL(url);

  return Promise.resolve(
    ok({
      url,
      scheme: "http",
      host: parsed.hostname,
      port: 80,
      addresses: ["93.184.216.34"],
    }),
  );
}


function text(body: string): { kind: "page"; mediaType: string; chunks: Uint8Array[] } {
  return { kind: "page", mediaType: "text/plain; charset=utf-8", chunks: [Buffer.from(body)] };
}


function setup(
  scripts: Parameters<typeof createFakeFetchPort>[0],
  overrides: { parser?: RobotsParser; resolve?: (url: string) => Promise<Result<FetchTarget, AppError>> } = {},
) {
  const port = createFakeFetchPort(scripts);
  const clock = createFakeClock();
  const policy = createRobotsPolicy({
    port,
    resolve: overrides.resolve ?? permissiveResolve,
    parser: overrides.parser ?? createRobotsParser(),
    clock,
    userAgent: UA,
  });

  return { port, clock, policy };
}

describe("what robots.txt decides", () => {
  it("refuses every URL under a host that says Disallow: /", async () => {
    const { policy } = setup({ "/robots.txt": text("User-agent: *\nDisallow: /\n") });

    const verdict = await policy.check(targetFor("/article"));

    assert.equal(verdict.ok, true);
    assert.equal(verdict.ok ? verdict.value.allowed : null, false);
    assert.equal(verdict.ok && !verdict.value.allowed ? verdict.value.reason : "", "robots_disallowed");
  });

  it("allows a URL the rules say nothing about", async () => {
    const { policy } = setup({ "/robots.txt": text("User-agent: *\nDisallow: /admin\n") });

    const verdict = await policy.check(targetFor("/article"));

    assert.equal(verdict.ok ? verdict.value.allowed : false, true);
    assert.equal(verdict.ok && verdict.value.allowed ? verdict.value.crawlDelayMs : -1, null);
  });

  it("reads crawl-delay in seconds and answers in milliseconds", async () => {
    const { policy } = setup({
      "/robots.txt": text("User-agent: *\nCrawl-delay: 2.5\nDisallow: /admin\n"),
    });

    const verdict = await policy.check(targetFor("/article"));

    assert.equal(verdict.ok && verdict.value.allowed ? verdict.value.crawlDelayMs : null, 2500);
  });

  it("treats a 404 as no rules at all, which is permission", async () => {
    const { policy, port } = setup({
      "/robots.txt": { kind: "page", mediaType: "text/plain", status: 404, chunks: [Buffer.from("nope")] },
    });

    const verdict = await policy.check(targetFor("/article"));

    assert.equal(verdict.ok ? verdict.value.allowed : false, true);
    assert.deepEqual(port.requested(), ["/robots.txt"], "only the robots.txt was asked for");
  });

  it("treats a 200 that is not text as no rules", async () => {
    const { policy } = setup({ "/robots.txt": { kind: "page", mediaType: "application/pdf", chunks: [Buffer.from("%PDF")] } });

    const verdict = await policy.check(targetFor("/article"));

    assert.equal(verdict.ok ? verdict.value.allowed : false, true);
  });

  it("does not go where it cannot read the rules: a 500 is robots_unavailable", async () => {
    const { policy } = setup({
      "/robots.txt": { kind: "page", mediaType: "text/plain", status: 500, chunks: [Buffer.from("oops")] },
    });

    const verdict = await policy.check(targetFor("/article"));

    assert.equal(verdict.ok ? verdict.value.allowed : true, false);
    assert.equal(
      verdict.ok && !verdict.value.allowed ? verdict.value.reason : "",
      "robots_unavailable",
    );
  });
});

describe("what it remembers", () => {
  it("answers a second URL on the same host without asking again", async () => {
    const { policy, port } = setup({ "/robots.txt": text("User-agent: *\nDisallow: /admin\n") });

    const first = await policy.check(targetFor("/one"));
    const second = await policy.check(targetFor("/two"));

    assert.equal(first.ok && first.value.fromCache, false);
    assert.equal(second.ok && second.value.fromCache, true);
    assert.deepEqual(port.requested(), ["/robots.txt"]);
  });

  it("forgets after an hour, and asks again", async () => {
    const { policy, port, clock } = setup({ "/robots.txt": text("User-agent: *\nDisallow: /admin\n") });

    await policy.check(targetFor("/one"));
    clock.advance(60 * 60 * 1000 + 1);
    await policy.check(targetFor("/two"));

    assert.deepEqual(port.requested(), ["/robots.txt", "/robots.txt"]);
  });

  it("keeps a refusal by the address guard out of the cache entirely", async () => {
    const refusals: string[] = [];
    const { policy, port } = setup(
      {},
      {
        resolve: (url) => {
          refusals.push(url);

          return Promise.resolve(
            err(
              appError("E_FETCH_BLOCKED", "the target resolves to 169.254.169.254", {
                reason: "metadata_address",
                target: "http://169.254.169.254/robots.txt",
              }),
            ),
          );
        },
      },
    );

    const first = await policy.check(targetFor("/one"));
    const second = await policy.check(targetFor("/two"));

    assert.equal(first.ok, false, "the refusal is the answer");
    assert.equal(first.ok ? "" : first.error.code, "E_FETCH_BLOCKED");
    assert.equal(first.ok ? "" : first.error.details?.["reason"], "metadata_address");
    assert.equal(second.ok, false, "and it is asked again rather than remembered as permission");
    assert.equal(refusals.length, 2, "the guard was consulted both times");
    assert.deepEqual(policy.remembered(), []);
    assert.deepEqual(port.requested(), [], "no socket was opened");
  });

  it("keeps a hijacked robots.txt from becoming a cached allow", async () => {
    // A robots.txt 302 towards the metadata service: the redirect is followed by
    // the adapter, refused by the guard, and that refusal comes back as a block.
    const { policy, port } = setup(
      {},
      {
        resolve: (url) =>
          Promise.resolve(
            url.includes("/robots.txt")
              ? err(
                  appError("E_FETCH_BLOCKED", "metadata service", {
                    reason: "metadata_address",
                    target: "http://169.254.169.254/latest/meta-data/",
                  }),
                )
              : permissiveResolve(url),
          ),
      },
    );

    const verdict = await policy.check(targetFor("/article"));

    assert.equal(verdict.ok, false);
    assert.equal(policy.remembered().length, 0);
    assert.deepEqual(port.requested(), []);
  });
});

describe("the skip it produces", () => {
  it("turns a refusal into an E_FETCH_BLOCKED the ledger can record", async () => {
    const { policy } = setup({ "/robots.txt": text("User-agent: *\nDisallow: /\n") });
    const target = targetFor("/article");
    const verdict = await policy.check(target);

    assert.equal(verdict.ok, true);

    const error = verdict.ok ? robotsSkipError(target, verdict.value) : null;

    assert.equal(error?.code, "E_FETCH_BLOCKED");
    assert.equal(error?.details?.["reason"], "robots_disallowed");
    assert.equal(error?.details?.["target"], target.url);
  });

  it("is null when the verdict is permission", async () => {
    const { policy } = setup({ "/robots.txt": text("User-agent: *\nDisallow: /admin\n") });
    const target = targetFor("/article");
    const verdict = await policy.check(target);

    assert.equal(verdict.ok ? robotsSkipError(target, verdict.value) : "not ok", null);
  });
});
