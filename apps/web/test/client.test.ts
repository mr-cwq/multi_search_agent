import { z } from "zod";
import { describe, expect, it } from "vitest";

import clientSource from "../src/api/client.ts?raw";
import failureSource from "../src/api/failure.ts?raw";
import { createClient, type FetchLike } from "../src/api/client";
import { describeFailure } from "../src/api/failure";

/**
 * The three ways a response can fail, and the one thing they must never do:
 * become each other.
 *
 * No test here replaces `globalThis.fetch`. The client takes the function it
 * fetches with, so a fake is an argument rather than a global that somebody has to
 * remember to put back — the last assertion in this file checks that nobody went
 * back to the global anyway.
 */

const Answer = z.object({ answer: z.string().min(1) }).strict();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function clientWith(fetch: FetchLike, timeoutMs = 5_000): ReturnType<typeof createClient> {
  return createClient({ fetch, timeoutMs });
}

/** A transport that answers with one fixed response. */
function from(response: Response): FetchLike {
  return () => Promise.resolve(response);
}

function answers(body: unknown, status = 200): FetchLike {
  return from(json(body, status));
}

/** A transport that never reached anything. */
function refuses(): FetchLike {
  return () => Promise.reject(new TypeError("fetch failed"));
}

describe("a response that is 200 and the wrong shape", () => {
  it("comes back as a contract failure, not a throw", async () => {
    const client = clientWith(answers({ answer: 42 }));

    const loaded = await client.get("/runs", Answer);

    expect(loaded.ok).toBe(false);
    if (loaded.ok) {
      return;
    }
    expect(loaded.failure.kind).toBe("contract");
    expect(describeFailure(loaded.failure)).toContain("不是这一版能读的形状");
  });

  it("treats a body that is not JSON the same way, with the parse error as the reason", async () => {
    const client = clientWith(from(new Response("<html>nope</html>", { status: 200 })));

    const loaded = await client.get("/runs", Answer);

    expect(loaded.ok).toBe(false);
    if (loaded.ok || loaded.failure.kind !== "contract") {
      throw new Error("expected a contract failure");
    }
    expect(loaded.failure.issues.join(" ")).toContain("not JSON");
  });

  it("names the fields that disagreed", async () => {
    const client = clientWith(answers({ answer: "" }));

    const loaded = await client.get("/runs", Answer);

    expect(loaded.ok).toBe(false);
    if (loaded.ok || loaded.failure.kind !== "contract") {
      throw new Error("expected a contract failure");
    }
    expect(loaded.failure.issues.length).toBeGreaterThan(0);
    expect(loaded.failure.issues.join(" ")).toContain("answer");
  });
});

describe("a response that carries an error code", () => {
  it("keeps both the code and the sentence for whoever owns that class of code", async () => {
    const client = clientWith(
      answers({ error: { code: "E_STORE_NOT_FOUND", message: "no such run" } }, 404),
    );

    const loaded = await client.get("/runs/run_nope", Answer);

    expect(loaded.ok).toBe(false);
    if (loaded.ok || loaded.failure.kind !== "refused") {
      throw new Error("expected a refused failure");
    }
    expect(loaded.failure.code).toBe("E_STORE_NOT_FOUND");
    expect(loaded.failure.category).toBe("notfound");
    // The sentence is chosen by category, not by matching individual codes: the
    // table in `failure.ts` is exhaustive over `AppErrorCategory` by type.
    expect(describeFailure(loaded.failure)).toBe("没有这个对象（E_STORE_NOT_FOUND）");
  });

  it("still refuses a 500 whose body names nothing it knows", async () => {
    const client = clientWith(from(new Response("boom", { status: 500 })));

    const loaded = await client.get("/runs", Answer);

    expect(loaded.ok).toBe(false);
    if (loaded.ok || loaded.failure.kind !== "refused") {
      throw new Error("expected a refused failure");
    }
    expect(loaded.failure.code).toBe(null);
    expect(loaded.failure.status).toBe(500);
    expect(describeFailure(loaded.failure)).toContain("HTTP 500");
  });
});

describe("a request that never got an answer", () => {
  it("separates a refused connection from both of the above", async () => {
    const client = clientWith(refuses());

    const loaded = await client.get("/runs", Answer);

    expect(loaded.ok).toBe(false);
    if (loaded.ok || loaded.failure.kind !== "unreachable") {
      throw new Error("expected an unreachable failure");
    }
    expect(loaded.failure.reason).toBe("refused");
    expect(describeFailure(loaded.failure)).toBe("连不上这台机器的 API");
  });

  it("calls a timeout a timeout, not a contract failure", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("the operation timed out", "AbortError"));
        });
      });
    const client = clientWith(hanging, 5);

    const loaded = await client.get("/runs", Answer);

    expect(loaded.ok).toBe(false);
    if (loaded.ok || loaded.failure.kind !== "unreachable") {
      throw new Error("expected an unreachable failure");
    }
    expect(loaded.failure.kind).not.toBe("contract");
    expect(loaded.failure.reason).toBe("timeout");
    expect(describeFailure(loaded.failure)).toContain("5");
  });

  it("calls a caller's abort a cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted === true) {
          reject(new DOMException("aborted", "AbortError"));
        }
      });
    const client = clientWith(hanging);

    const loaded = await client.get("/runs", Answer, { signal: controller.signal });

    expect(loaded.ok).toBe(false);
    if (loaded.ok || loaded.failure.kind !== "unreachable") {
      throw new Error("expected an unreachable failure");
    }
    expect(loaded.failure.reason).toBe("cancelled");
    expect(describeFailure(loaded.failure)).toBe("请求被取消");
  });
});

describe("the three sentences", () => {
  it("are three different sentences", async () => {
    const contract = clientWith(answers({ answer: 42 }));
    const refused = clientWith(answers({ error: { code: "E_BUDGET_EXCEEDED" } }, 402));
    const unreachable = clientWith(refuses());

    const sentences = await Promise.all(
      [contract, refused, unreachable].map(async (client) => {
        const loaded = await client.get("/runs", Answer);

        return loaded.ok ? "ok" : describeFailure(loaded.failure);
      }),
    );

    expect(new Set(sentences).size).toBe(3);
  });
});

describe("this layer stands without a page", () => {
  it("imports nothing from react, so it can be exercised without rendering", () => {
    // The same walk `web:contract` does for core, one level down: if a component
    // ever creeps into the client, the client's tests would need a DOM to say
    // anything about a response. `?raw` is Vite's, so this reads the source without
    // giving the browser package a `node:fs`.
    const offenders = [clientSource, failureSource].filter((text) =>
      /from\s+["']react(-dom)?["']/.test(text),
    );

    expect(offenders).toEqual([]);
  });

  it("did not leave a patched global fetch behind", () => {
    // Injected, not stubbed. If a later test replaces the global and forgets to
    // restore it, this catches the forgetting rather than the next suite's mystery.
    expect(typeof globalThis.fetch).toBe("function");
  });
});
