import { describe, expect, it } from "vitest";

import { createReadabilityExtractor } from "../src/adapters/extract/readability-extractor.js";

/**
 * What the extractor refuses, and what it keeps out of the blocks.
 *
 * The fixture suite proves this on real pages; these cases prove the rules one
 * at a time, so a failure says which rule broke rather than "the article looked
 * different".
 */

const PARAGRAPH =
  "The quarterly figure is forty-two cents per share, which the company repeated in its letter to shareholders and again on the earnings call, and which a second outlet reported the same afternoon.";

function page(body: string): string {
  return `<html><head><title>Report</title></head><body>${body}</body></html>`;
}

const extractor = createReadabilityExtractor();

describe("the readability extractor", () => {
  it("keeps the article's paragraphs and nothing around them", () => {
    const html = page(`
      <nav><a href="/">Front page</a><a href="/topics">Browse topics</a></nav>
      <article>
        <h1>Quarterly report</h1>
        <h2>What the numbers say</h2>
        <p>${PARAGRAPH}</p>
        <p>${PARAGRAPH.replace("forty-two", "forty-three")}</p>
      </article>
      <footer><p>© 2026 Example Press. Privacy policy.</p></footer>
    `);

    const article = extractor.extract({ url: "https://example.test/a", html });

    expect(article).not.toBeNull();
    expect(article?.blocks).toHaveLength(2);
    expect(article?.blocks[0]).toBe(PARAGRAPH);

    for (const block of article?.blocks ?? []) {
      expect(block).not.toContain("Browse topics");
      expect(block).not.toContain("Privacy policy");
      expect(block).not.toContain("Quarterly report");
      expect(block).not.toContain("What the numbers say");
    }
  });

  it("refuses a page whose text is mostly replacement characters", () => {
    const mangled = "\uFFFD".repeat(400);
    const html = page(`<article><p>${mangled}</p><p>${mangled}</p></article>`);

    expect(extractor.extract({ url: "https://example.test/m", html })).toBeNull();
  });

  it("refuses a page with less prose than an article needs", () => {
    const html = page("<article><p>Three words and nothing else.</p></article>");

    expect(extractor.extract({ url: "https://example.test/s", html })).toBeNull();
  });

  it("refuses markup with no article in it", () => {
    const html = page("<div><span>2026</span><span>42</span></div>");

    expect(extractor.extract({ url: "https://example.test/n", html })).toBeNull();
  });

  it("normalizes the whitespace a page's line breaks drag in", () => {
    const html = page(`<article><p>  The   figure\n  is\n forty-two.  </p><p>${PARAGRAPH}</p></article>`);

    const article = extractor.extract({ url: "https://example.test/w", html });

    expect(article?.blocks[0]).toBe("The figure is forty-two.");
  });
});
