/**
 * One candidate result a search Source returned, before anything was fetched.
 *
 * It is a *lead*, never a citation: the words in `snippet` are the engine's
 * paraphrase, and `publishedAt` is whatever the engine or the page claimed. Only
 * after the URL survives the fetch gates and the page survives extraction does
 * anything here become Evidence.
 *
 * The type lives in the domain because two layers have an opinion about it: a
 * Source port returns hits, and selection ranks them. A port may import a domain
 * type; the domain may not import a port.
 */
export interface SearchHit {
  readonly url: string;
  readonly title: string;
  /** The result's description, which is a paraphrase, never a quote. */
  readonly snippet: string;
  /** Publication time in epoch milliseconds, or `null` when the engine did not say. */
  readonly publishedAt: number | null;
}
