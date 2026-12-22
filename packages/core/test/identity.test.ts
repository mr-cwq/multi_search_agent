import { describe, expect, it } from "vitest";

import {
  canonicalizeUrl,
  evidenceIdInput,
  makeEvidenceId,
  normalizeQuote,
} from "../src/domain/identity.js";

function canonical(raw: string): string {
  const result = canonicalizeUrl(raw);
  if (!result.ok) {
    throw new Error(`expected ${raw} to canonicalise, got ${result.error.code}`);
  }

  return result.value;
}

describe("canonicalizeUrl", () => {
  it("folds the differences the server would ignore", () => {
    expect(canonical("HTTP://Example.COM:80/a/b?b=2&a=1#frag")).toBe("http://example.com/a/b?a=1&b=2");
    expect(canonical("https://example.com:443/x")).toBe("https://example.com/x");
    expect(canonical("https://example.com/a/")).toBe("https://example.com/a");
    expect(canonical("https://example.com/a////")).toBe("https://example.com/a");
    expect(canonical("https://example.com/p?b=1&a=2")).toBe("https://example.com/p?a=2&b=1");
    expect(canonical("https://example.com/p?a=2&a=1")).toBe("https://example.com/p?a=1&a=2");
  });

  it("keeps a bare origin addressable", () => {
    expect(canonical("https://example.com")).toBe("https://example.com/");
    expect(canonical("https://example.com/")).toBe("https://example.com/");
  });

  it("drops tracking parameters whatever their case", () => {
    expect(canonical("https://example.com/a?utm_source=x&gclid=y&id=7")).toBe(
      "https://example.com/a?id=7",
    );
    expect(canonical("https://example.com/a?UTM_Medium=x&FBclid=z")).toBe("https://example.com/a");
  });

  it("keeps the path case, because the server does", () => {
    expect(canonical("https://example.com/A/B")).toBe("https://example.com/A/B");
  });

  it("treats www and the apex as different sites", () => {
    expect(canonical("https://www.example.com/x")).not.toBe(canonical("https://example.com/x"));
  });

  it("refuses what the fetcher could never reach", () => {
    for (const raw of [
      "ftp://example.com/x",
      "mailto:someone@example.com",
      "https://user:pw@example.com/",
      "not a url",
      "",
    ]) {
      const result = canonicalizeUrl(raw);
      expect(result.ok, raw).toBe(false);

      if (!result.ok) {
        expect(result.error.code).toBe("E_INPUT_INVALID_VALUE");
      }
    }
  });
});

describe("normalizeQuote", () => {
  it("collapses the whitespace a DOM walk drags in", () => {
    expect(normalizeQuote("  the \n\t quick   brown  fox ")).toBe("the quick brown fox");
  });

  it("leaves a quote that is already clean alone", () => {
    expect(normalizeQuote("already clean")).toBe("already clean");
  });
});

describe("evidence id input", () => {
  it("joins the three parts that make a passage unique", () => {
    expect(evidenceIdInput("https://example.com/a", 0, "hello")).toBe(
      "https://example.com/a\n0\nhello",
    );
  });

  it("keeps the offset distinguishable from the quote", () => {
    expect(evidenceIdInput("https://example.com/a", 1, "0")).not.toBe(
      evidenceIdInput("https://example.com/a", 0, "1"),
    );
  });
});

describe("makeEvidenceId", () => {
  it("takes twelve hex characters from whatever hash it is handed", () => {
    expect(makeEvidenceId("https://example.com/a", 0, "hello", () => "0123456789abcdef")).toBe(
      "ev_0123456789ab",
    );
  });

  it("asks the hash for the composed input, not for the parts", () => {
    const seen: string[] = [];
    makeEvidenceId("https://example.com/a", 7, "hello", (text) => {
      seen.push(text);

      return "0123456789abcdef";
    });

    expect(seen).toEqual(["https://example.com/a\n7\nhello"]);
  });
});
