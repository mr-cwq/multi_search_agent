import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

import type { ExtractedArticle, ExtractInput, PageExtractor } from "../../ports/extract.js";

/**
 * `@mozilla/readability` on top of `linkedom`, behind PageExtractor.
 *
 * Readability decides which subtree of an HTML document is the article; this
 * file decides what "the article's prose" means afterwards. That second part is
 * the reason the adapter does not simply return `article.textContent`: the
 * media's own headings, inline captions and pull quotes all live in the same
 * string there, and a passage cut from a heading is a passage about nothing. So
 * the article's HTML is walked again and only its paragraphs, quotes, list items
 * and preformatted blocks become blocks — a heading inside the article is still
 * a heading.
 *
 * Two pages are refused outright. One with fewer than `minChars` characters of
 * prose is not an article. One whose text is mostly U+FFFD was decoded with the
 * wrong encoding: quoting mojibake would store evidence nobody can read, and
 * quoting nothing is the honest answer.
 */

/** What counts as prose. Tables and definition lists are left out: they quote badly. */
const BLOCK_SELECTOR = "p, blockquote, li, pre";

/** An ancestor that makes its descendants not-prose, whatever element they are. */
const NOT_PROSE = "h1, h2, h3, h4, h5, h6, nav, footer, aside, form, table";

const REPLACEMENT_CHARACTER = "\uFFFD";
const ANY_WHITESPACE = /\s+/gu;

/**
 * The slice of a DOM this adapter uses, declared here rather than taken from
 * linkedom's own types: those refer to the DOM lib, which this project does not
 * load, so they resolve to `any` and defeat the type checking the rest of the
 * repo relies on. The two are reconciled at the one place they meet.
 */
interface DomElement {
  readonly textContent: string | null;
  closest(selectors: string): DomElement | null;
}

interface DomDocument {
  querySelectorAll(selectors: string): Iterable<DomElement>;
}

function parseDocument(html: string): DomDocument {
  const parsed = parseHTML(html) as unknown as { document: DomDocument };

  return parsed.document;
}

export interface ReadabilityExtractorOptions {
  /** The share of U+FFFD above which the text is treated as mojibake. */
  readonly maxReplacementRatio?: number;
  /** The least prose, in characters, that makes a page an article. */
  readonly minChars?: number;
}

export const DEFAULT_MAX_REPLACEMENT_RATIO = 0.02;
export const DEFAULT_MIN_CHARS = 200;

function normalize(text: string): string {
  return text.replace(ANY_WHITESPACE, " ").trim();
}

function replacementShare(text: string): number {
  if (text === "") {
    return 1;
  }

  let count = 0;

  for (const character of text) {
    if (character === REPLACEMENT_CHARACTER) {
      count += 1;
    }
  }

  return count / text.length;
}

/** The article's paragraphs, in document order, without its headings. */
function blocksOf(articleHtml: string): readonly string[] {
  const document = parseDocument(articleHtml);
  const blocks: string[] = [];

  for (const element of document.querySelectorAll(BLOCK_SELECTOR)) {
    if (element.closest(NOT_PROSE) !== null) {
      continue;
    }

    const text = normalize(element.textContent ?? "");

    if (text !== "") {
      blocks.push(text);
    }
  }

  return blocks;
}

/**
 * Reads one page. Every failure mode is `null` rather than a throw: extraction is
 * a best-effort reading of someone else's markup, and a page whose HTML defeats
 * the parser is not a crash, it is a page with nothing to quote.
 */
export function createReadabilityExtractor(
  options: ReadabilityExtractorOptions = {},
): PageExtractor {
  const maxReplacementRatio = options.maxReplacementRatio ?? DEFAULT_MAX_REPLACEMENT_RATIO;
  const minChars = options.minChars ?? DEFAULT_MIN_CHARS;

  return {
    extract({ html }: ExtractInput): ExtractedArticle | null {
      let article: ReturnType<Readability["parse"]>;

      try {
        // Readability's declared parameter is the DOM's Document, which this
        // project's lib does not load; the runtime object is the document linkedom
        // just built, so it is handed over as is.
        article = new Readability(parseDocument(html)).parse();
      } catch {
        return null;
      }

      const content = article?.content ?? null;

      if (article === null || content === null) {
        return null;
      }

      const blocks = blocksOf(content);
      const prose = blocks.join("\n\n");

      if (prose.length < minChars || replacementShare(prose) > maxReplacementRatio) {
        return null;
      }

      const title = normalize(article.title ?? "");

      return { title: title === "" ? null : title, blocks };
    },
  };
}
