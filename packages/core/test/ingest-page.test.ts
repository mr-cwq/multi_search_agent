import { describe, expect, it } from "vitest";

import { chunkBlocks, composeBlocks } from "../src/domain/chunk.js";
import { isAnchored } from "../src/domain/passage.js";
import type { AppError } from "../src/domain/errors.js";
import type { FetchedPage } from "../src/application/fetch-page.js";
import { ingestPage } from "../src/application/ingest-page.js";
import { sha256Hex } from "../src/adapters/ids/hash.js";
import type { ExtractedArticle, PageExtractor } from "../src/ports/extract.js";

/**
 * The rules a passage has to satisfy before it is allowed to be evidence: it is a
 * verbatim slice of the document text, it is 200–800 characters, it starts on a
 * sentence and ends on one, and a page never contributes more than three.
 *
 * The text here is generated so the sentence boundaries are known exactly; the
 * real pages are in `ingest-page.fixture.test.ts`.
 */

function sentence(index: number, each = 62): string {
  const base = `Sentence ${String(index)} states one checkable fact about the subject of this page and says where the fact came from`;
  const body = base.length >= each - 1 ? base.slice(0, each - 1) : base.padEnd(each - 1, "y");

  return `${body}.`;
}

function paragraph(count: number, each = 62, offset = 0): string {
  return Array.from({ length: count }, (_, index) => sentence(offset + index, each)).join(" ");
}

function sentencesOf(blocks: readonly string[]): readonly string[] {
  return blocks.flatMap((block) => block.split(/(?<=\.)\s+/u));
}

function stubExtractor(blocks: readonly string[], title: string | null = "A page"): PageExtractor {
  return { extract: (): ExtractedArticle => ({ title, blocks }) };
}

const PAGE: FetchedPage = {
  url: "https://example.test/article",
  status: 200,
  mediaType: "text/html",
  charset: "utf-8",
  text: "<html><body><p>irrelevant to this test</p></body></html>",
  bytes: 4096,
};

function spansOf(blocks: readonly string[]) {
  const { text, blocks: composed } = composeBlocks(blocks);

  return { text, spans: chunkBlocks(text, composed) };
}

describe("chunking", () => {
  it("keeps every passage between 200 and 800 characters", () => {
    const { spans } = spansOf([paragraph(5), paragraph(5, 62, 10), paragraph(9, 62, 20)]);

    expect(spans.length).toBeGreaterThan(0);
    for (const span of spans) {
      expect(span.quote.length).toBeGreaterThanOrEqual(200);
      expect(span.quote.length).toBeLessThanOrEqual(800);
    }
  });

  it("starts and ends every passage on a sentence boundary", () => {
    const blocks = [paragraph(5), paragraph(9, 62, 10)];
    const { text, spans } = spansOf(blocks);
    const sentences = sentencesOf(blocks);

    for (const span of spans) {
      expect(isAnchored(text, span.offset, span.quote)).toBe(true);
      expect(sentences.some((sentence) => span.quote.startsWith(sentence))).toBe(true);
      expect(sentences.some((sentence) => span.quote.endsWith(sentence))).toBe(true);
      expect(span.quote).toBe(span.quote.trim());
    }
  });

  it("prefers a paragraph end over filling the ceiling", () => {
    const first = paragraph(4);
    const second = paragraph(4, 62, 10);
    const { spans } = spansOf([first, second]);

    expect(spans).toHaveLength(2);
    expect(spans[0]?.quote).not.toContain("Sentence 10");
    expect(spans[1]?.quote).toContain("Sentence 10");
  });

  it("cuts an over-long paragraph at its sentences rather than inside one", () => {
    const blocks = [paragraph(20)];
    const { text, spans } = spansOf(blocks);

    expect(spans.length).toBeGreaterThan(1);
    for (const span of spans) {
      const after = text.charAt(span.offset + span.quote.length);

      expect(span.quote.length).toBeLessThanOrEqual(800);
      expect(span.quote.endsWith(".")).toBe(true);
      // The next character is the page's own spacing or the end of it — never
      // the middle of a sentence the cut went through.
      expect(after === "" || after === " ").toBe(true);
    }
  });

  it("merges a short paragraph into the passage before it when there is room", () => {
    const long = paragraph(3);
    const short = "A closing line of only forty characters or so.";
    const { spans } = spansOf([long, short]);

    expect(spans).toHaveLength(1);
    expect(spans[0]?.quote).toContain("A closing line");
  });

  it("drops a paragraph too short to stand alone at the end of a page", () => {
    const long = paragraph(4);
    const short = "A last line nobody could quote on its own.";
    const { spans } = spansOf([long, short]);

    expect(spans).toHaveLength(1);
    expect(spans[0]?.quote).not.toContain("A last line");
  });

  it("skips a single sentence longer than the ceiling instead of cutting it", () => {
    const blocks = ["x".repeat(900)];
    const { spans } = spansOf(blocks);

    expect(spans).toEqual([]);
  });

  it("does not quote the same words twice from one page", () => {
    const repeated = paragraph(4);
    const { spans } = spansOf([repeated, repeated]);

    expect(spans).toHaveLength(1);
  });

  it("takes at most three passages from one page", () => {
    const blocks = Array.from({ length: 6 }, (_, index) => paragraph(4, 62, index * 10));
    const { spans } = spansOf(blocks);

    expect(spans).toHaveLength(3);
    expect(spans[0]?.offset).toBeLessThan(spans[1]?.offset ?? 0);
  });
});

describe("ingesting a page", () => {
  const deps = { extractor: stubExtractor([paragraph(4), paragraph(4, 62, 10)]), hash: sha256Hex };

  it("mints passages anchored in the text it returns", () => {
    const result = ingestPage(PAGE, deps);

    if (!result.ok) {
      throw new Error(`expected a page, got ${result.error.code}`);
    }

    const { text, passages, htmlHash, url, charset, bytes, title } = result.value;

    expect(url).toBe(PAGE.url);
    expect(charset).toBe("utf-8");
    expect(bytes).toBe(PAGE.bytes);
    expect(title).toBe("A page");
    expect(htmlHash).toBe(sha256Hex(PAGE.text));
    expect(passages).toHaveLength(2);

    for (const passage of passages) {
      expect(passage.id).toMatch(/^ev_[0-9a-f]{12}$/u);
      expect(isAnchored(text, passage.offset, passage.quote)).toBe(true);
      // The date comes from the search hit, never from the page.
      expect(passage.publishedAt).toBeNull();
    }
  });

  it("gives the same page the same passage ids every time", () => {
    const first = ingestPage(PAGE, deps);
    const second = ingestPage(PAGE, deps);

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("refuses a page the extractor found no prose in", () => {
    const result = ingestPage(PAGE, { extractor: stubExtractor([]), hash: sha256Hex });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      const error: AppError = result.error;

      expect(error.code).toBe("E_FETCH_BLOCKED");
      expect(error.details?.["reason"]).toBe("no_article");
      expect(error.details?.["target"]).toBe(PAGE.url);
    }
  });

  it("refuses a page whose only prose is too short to quote", () => {
    const result = ingestPage(PAGE, {
      extractor: stubExtractor(["Three words and nothing else."]),
      hash: sha256Hex,
    });

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error.details?.["reason"]).toBe("no_article");
  });
});
