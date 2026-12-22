import { describe, expect, it } from "vitest";

import { newEvidenceId, quoteHash, urlHash } from "../src/adapters/ids/evidence-id.js";
import { sha256Hex } from "../src/adapters/ids/hash.js";

describe("sha256Hex", () => {
  it("matches the published vector for abc", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("is lowercase hex of the full digest length", () => {
    expect(sha256Hex("")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("evidence identity", () => {
  it("hashes the canonical URL, not the one it was handed", () => {
    const hash = urlHash("HTTP://Example.COM:80/a?utm_source=x");

    expect(hash.ok && hash.value).toBe(
      "5bd48fa66118084cc32779267a31116dc05c70bcbca0f28e990cd58ce10afeae",
    );
  });

  it("hashes a quote after collapsing its whitespace", () => {
    expect(quoteHash("  the   quick brown fox ")).toBe(
      "9ecb36561341d18eb65484e833efea61edc74b84cf5e6ae1b81c63533e25fc8f",
    );
  });

  it("derives a readable id that is stable and specific", () => {
    const id = newEvidenceId("https://example.com/a", 0, "hello");

    expect(id.ok && id.value).toBe("ev_001c1f0a78d0");

    const later = newEvidenceId("https://example.com/a", 1, "hello");
    expect(later.ok && later.value).not.toBe("ev_001c1f0a78d0");

    const oneCharOff = newEvidenceId("https://example.com/a", 0, "hellp");
    expect(oneCharOff.ok && oneCharOff.value).not.toBe("ev_001c1f0a78d0");
  });

  it("refuses to mint an id for a URL the fetcher could not use", () => {
    const result = newEvidenceId("ftp://example.com/x", 0, "hello");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("E_INPUT_INVALID_VALUE");
    }
  });
});
