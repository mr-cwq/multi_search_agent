import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { fetchPage } from "../src/application/fetch-page.js";
import { resolveTarget } from "../src/application/resolve-target.js";
import { DEFAULT_MAX_REDIRECTS, createUndiciFetchPort } from "../src/adapters/http/undici-fetch-port.js";
import type { AppError } from "../src/domain/errors.js";
import { fetchSkipOf } from "../src/domain/fetch-skip.js";
import { ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { FetchPort, FetchTarget } from "../src/ports/fetch.js";
import type { Resolver } from "../src/ports/resolver.js";

import { FIXTURE, describeFetchContract } from "./support/fetch-contract.js";
import type { FetchHarness } from "./support/fetch-contract.js";
import { JUMPS, startFixtureSite } from "./support/fixture-site.js";
import type { FixtureSite } from "./support/fixture-site.js";

/**
 * The production adapter, against a real socket on loopback.
 *
 * Ticket 04's contract runs here unchanged — the point of an adapter is that
 * the gates cannot tell which one produced the bytes. The cases after it are
 * about what only a real client can do wrong: following a redirect it should
 * have refused, keeping a socket after the caller gave up, leaving a handle
 * behind for the process to hang on.
 */

/** The fixture hosts are literals or stubs; a real DNS query here is a bug. */
const NO_DNS: Resolver = {
  resolve: () => {
    throw new Error("the hop guard asked DNS about a host it should not have resolved");
  },
};

function targetFor(site: FixtureSite, path: string, host = "127.0.0.1"): FetchTarget {
  return {
    url: `http://${host}:${String(site.port)}${path}`,
    scheme: "http",
    host,
    port: site.port,
    addresses: ["127.0.0.1"],
  };
}

/**
 * The real hop guard, plus one concession: the fixture's own port is trusted,
 * because `checkTargetUrl` only lets 80 and 443 through and the site cannot
 * hold either on a test machine. Everything else goes through the real checks —
 * `127.0.0.1:8080`, `169.254.169.254` and `file:` are refused by the code under
 * test, not by the stub.
 */
function hopResolver(site: FixtureSite): (url: string) => Promise<Result<FetchTarget, AppError>> {
  return async (url) => {
    const parsed = new URL(url);

    if (parsed.port === String(site.port) && parsed.protocol === "http:") {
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

/** Counts what the fetch cost, the way ticket 04's cases expect to read it. */
function counted(inner: FetchPort): {
  port: FetchPort;
  pulled: () => number;
  discarded: () => number;
} {
  let pulled = 0;
  let discarded = 0;

  const port: FetchPort = {
    async fetch(target, options) {
      const result = await inner.fetch(target, options);

      if (!result.ok) {
        return result;
      }

      const response = result.value;

      async function* body(): AsyncGenerator<Uint8Array> {
        for await (const chunk of response.body) {
          pulled += chunk.byteLength;
          yield chunk;
        }
      }

      return ok({
        url: response.url,
        status: response.status,
        headers: response.headers,
        body: body(),
        discard: () => {
          discarded += 1;
          response.discard();
        },
      });
    },
  };

  return { port, pulled: () => pulled, discarded: () => discarded };
}

async function createHarness(): Promise<FetchHarness> {
  const site = await startFixtureSite();
  const wrapped = counted(createUndiciFetchPort({ resolve: hopResolver(site) }));

  return {
    port: wrapped.port,
    target: (path) => targetFor(site, path),
    pulled: wrapped.pulled,
    discarded: wrapped.discarded,
    close: () => site.close(),
  };
}

describeFetchContract("undici over loopback", createHarness);

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;

  while (Date.now() < deadline) {
    if (done()) {
      return;
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }

  assert.fail(`${what} did not happen within 2s`);
}

function expectFailure(result: Result<unknown, AppError>, what: string): AppError {
  if (result.ok) {
    assert.fail(`${what}: expected a failure, got a page`);
  }

  return result.error;
}

describe("the hop guard", () => {
  it("refuses a 302 to the metadata service before the second hop is dialled", async () => {
    const site = await startFixtureSite();

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const error = expectFailure(
        await fetchPage(port, targetFor(site, JUMPS.metadata)),
        "metadata redirect",
      );

      assert.equal(error.code, "E_FETCH_BLOCKED");
      assert.equal(error.details?.["reason"], "metadata_address");
      assert.equal(site.requests().length, 1, "the second hop never reached a socket");
      assert.equal(fetchSkipOf(error)?.reason, "metadata_address");
    } finally {
      await site.close();
    }
  });

  it("refuses a 302 to a loopback service port, naming the port", async () => {
    const site = await startFixtureSite();

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const error = expectFailure(
        await fetchPage(port, targetFor(site, JUMPS.loopback)),
        "loopback redirect",
      );

      // Ports are judged before addresses, so 8080 is refused as a service port
      // rather than as a private host: the cheaper question stopped it first.
      assert.equal(error.code, "E_FETCH_BLOCKED");
      assert.equal(error.details?.["reason"], "bad_port");
      assert.equal(site.requests().length, 1);
    } finally {
      await site.close();
    }
  });

  it("refuses a 302 to loopback on a web port, naming the address", async () => {
    const site = await startFixtureSite();

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const error = expectFailure(
        await fetchPage(port, targetFor(site, JUMPS.local)),
        "loopback redirect on 80",
      );

      assert.equal(error.details?.["reason"], "private_address");
      assert.equal(site.requests().length, 1);
    } finally {
      await site.close();
    }
  });

  it("refuses a 302 to a scheme that is not a page", async () => {
    const site = await startFixtureSite();

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const error = expectFailure(await fetchPage(port, targetFor(site, JUMPS.file)), "file redirect");

      assert.equal(error.details?.["reason"], "bad_scheme");
      assert.equal(site.requests().length, 1);
    } finally {
      await site.close();
    }
  });

  it("gives up on a redirect loop and calls it a skip", async () => {
    const site = await startFixtureSite();

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const error = expectFailure(await fetchPage(port, targetFor(site, JUMPS.self)), "loop");

      assert.equal(error.code, "E_FETCH_BLOCKED");
      assert.equal(error.details?.["reason"], "redirect_limit");
      assert.equal(error.details?.["limit"], String(DEFAULT_MAX_REDIRECTS));
      assert.equal(
        site.requests().length,
        DEFAULT_MAX_REDIRECTS + 1,
        "five redirects were followed, and the sixth was refused",
      );
      assert.equal(fetchSkipOf(error)?.reason, "redirect_limit");
    } finally {
      await site.close();
    }
  });

  it("follows a redirect to another host, and asks as that host", async () => {
    const site = await startFixtureSite();

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const page = await fetchPage(port, targetFor(site, JUMPS.cross, "first.test"));

      if (!page.ok) {
        assert.fail(`expected the second host's page, got ${page.error.code}`);
      }

      assert.equal(page.value.url, `http://second.test:${String(site.port)}${FIXTURE.page}`);

      const [first, second] = site.requests();

      assert.equal(first?.host, `first.test:${String(site.port)}`);
      assert.equal(second?.host, `second.test:${String(site.port)}`, "the second hop named the new host");
      assert.ok((second?.userAgent ?? "") !== "", "and still introduced itself");
      assert.equal(second?.path, FIXTURE.page, "and asked for the redirect's path");
    } finally {
      await site.close();
    }
  });
  it("refuses a body it cannot decode instead of passing it off as text", async () => {
    const site = await startFixtureSite();

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const error = expectFailure(await fetchPage(port, targetFor(site, FIXTURE.zstd)), "zstd body");

      assert.equal(error.code, "E_FETCH_BLOCKED");
      assert.equal(error.details?.["reason"], "unsupported_type");
      assert.equal(error.details?.["encoding"], "zstd");
      assert.equal(fetchSkipOf(error)?.reason, "unsupported_type");
    } finally {
      await site.close();
    }
  });
});

describe("giving up", () => {
  it("closes the socket when the caller cancels", async () => {
    const site = await startFixtureSite();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60);

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const result = await fetchPage(port, targetFor(site, FIXTURE.slow), {
        signal: controller.signal,
      });

      assert.equal(result.ok, false);
      assert.equal(result.ok ? "" : result.error.code, "E_CANCELLED");
      await until(() => site.closed() >= 1, "the site seeing its connection closed");
    } finally {
      clearTimeout(timer);
      await site.close();
    }
  });

  it("closes the socket when the deadline passes", async () => {
    const site = await startFixtureSite();

    try {
      const port = createUndiciFetchPort({ resolve: hopResolver(site) });
      const result = await fetchPage(port, targetFor(site, FIXTURE.slow), { timeoutMs: 100 });

      assert.equal(result.ok, false);
      assert.equal(result.ok ? "" : result.error.code, "E_FETCH_TIMEOUT");
      await until(() => site.closed() >= 1, "the site seeing its connection closed");
    } finally {
      await site.close();
    }
  });

  it("leaves no socket for the process to wait on", async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });

    const sockets = process.getActiveResourcesInfo().filter((name) => name.startsWith("TCP"));

    assert.deepEqual(sockets, [], "a fetch outlived its socket");
  });
});

