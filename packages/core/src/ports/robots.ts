/**
 * robots.txt, without the parser.
 *
 * The parsing is an adapter's job because it is a package (`robots-parser`) and
 * the application may not name packages. What stays here is the part that has
 * to be identical for every parser: a rule set answers three questions, and
 * "no opinion" is a distinct answer from "allowed".
 */

/** One host's rules, as the application will ask them. */
export interface RobotsRules {
  /**
   * `true` when a rule allows the path, `false` when one disallows it, and
   * `null` when the file says nothing about it. The three are not two: a
   * caller may want to treat silence differently from permission.
   */
  allows(url: string, userAgent: string): boolean | null;

  /** `crawl-delay` in seconds, or `null` when the file does not set one. */
  crawlDelaySeconds(userAgent: string): number | null;
}

export interface RobotsParser {
  /**
   * Parses the body of a robots.txt served from `url`. `null` means the body is
   * not a robots.txt this parser will honour — an HTML error page served with a
   * 200, for instance — and is treated as no rules rather than as no access.
   */
  parse(url: string, body: string): RobotsRules | null;
}
