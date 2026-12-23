/**
 * A page's prose, without the page.
 *
 * Extraction is an adapter's job because it is a package and a pile of
 * heuristics about which parts of an HTML document are the article. What the
 * port fixes is the shape of the answer: a title, and the paragraphs that are
 * the article's body — never navigation, never the footer, never a heading.
 *
 * `null` is a real answer: the page had no prose to read. A page of numbers, a
 * page of navigation, a page decoded into mojibake — all of those are pages this
 * port declines, and the caller records a skip rather than storing nonsense.
 */

export interface ExtractInput {
  /** The URL the bytes came from, used for relative links and for the error trail. */
  readonly url: string;
  /** The decoded HTML, exactly as the fetch gates handed it over. */
  readonly html: string;
}

export interface ExtractedArticle {
  /** The article's own title, or `null` when the page did not carry one. */
  readonly title: string | null;
  /** The body's paragraphs, in reading order, each already whitespace-normalized. */
  readonly blocks: readonly string[];
}

export interface PageExtractor {
  /** The article in `input`, or `null` when the page has no prose worth quoting. */
  extract(input: ExtractInput): ExtractedArticle | null;
}
