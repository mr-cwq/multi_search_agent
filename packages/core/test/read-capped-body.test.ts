import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { readCappedBody } from "../src/application/read-capped-body.js";

/** A source that hands out fixed chunks, counts them, and can be cut off. */
function source(chunks: readonly (readonly number[])[]): {
  body: AsyncIterable<Uint8Array>;
  pulled: () => number;
} {
  let pulled = 0;

  return {
    pulled: () => pulled,
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) {
          // One microtask per chunk, so the body arrives the way a stream does.
          await Promise.resolve();
          pulled += chunk.length;
          yield Uint8Array.from(chunk);
        }
      },
    },
  };
}

describe("readCappedBody", () => {
  it("joins what is under the cap into one buffer", async () => {
    const page = source([[1, 2], [3], [4, 5, 6]]);
    const result = await readCappedBody(page.body, { maxBytes: 6 });

    assert.equal(result.ok, true);
    assert.deepEqual([...(result.ok ? result.value.bytes : [])], [1, 2, 3, 4, 5, 6]);
    assert.equal(result.ok ? result.value.pulled : -1, 6);
  });

  it("treats a body of exactly the cap as whole", async () => {
    const page = source([[1, 2, 3, 4]]);
    const result = await readCappedBody(page.body, { maxBytes: 4 });

    assert.equal(result.ok, true, "the cap is a limit, not a prejudice");
  });

  it("stops at the first chunk that crosses the cap, and says how far it got", async () => {
    const tenChunks = Array.from({ length: 10 }, () => [1, 2, 3, 4]);
    const page = source(tenChunks);
    const result = await readCappedBody(page.body, { maxBytes: 8 });

    assert.equal(result.ok, false);
    assert.equal(result.ok ? "" : result.error.code, "E_FETCH_TOO_LARGE");
    assert.deepEqual(result.ok ? {} : result.error.details, {
      reason: "too_large",
      limit: "8",
      read: "12",
    });
    assert.equal(page.pulled(), 12, "the source was not drained to find out how big it was");
  });

  it("reports a cancel instead of a short page when the signal fires mid-stream", async () => {
    const controller = new AbortController();
    const body: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield Uint8Array.from([1, 2]);
        controller.abort();
      },
    };

    const result = await readCappedBody(body, { maxBytes: 1024, signal: controller.signal });

    assert.equal(result.ok, false);
    assert.equal(result.ok ? "" : result.error.code, "E_CANCELLED");
    assert.equal(result.ok ? "" : result.error.details?.["reason"], "cancelled");
  });

  it("keeps a page that was already cut off from passing as whole", async () => {
    const controller = new AbortController();
    const body: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield Uint8Array.from([1, 2]);
        controller.abort();
        return;
      },
    };

    const result = await readCappedBody(body, { maxBytes: 1024, signal: controller.signal });

    assert.equal(result.ok, false, "a stream that ended early is not a document");
  });
});
