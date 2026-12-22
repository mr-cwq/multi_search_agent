import robotsParser from "robots-parser";

import type { RobotsParser, RobotsRules } from "../../ports/robots.js";

/**
 * `robots-parser`, behind the port.
 *
 * Two translations are the reason this file exists rather than the package
 * being called directly:
 *
 * - The package answers `undefined` for "no rule matched"; the port spells that
 *   `null`, so every caller handles three outcomes and not two.
 * - The package needs the robots.txt's own URL to resolve relative `Disallow`
 *   patterns and to know which host the rules belong to. Passing it is the
 *   adapter's job, from the URL the file was actually fetched from.
 */
export function createRobotsParser(): RobotsParser {
  return {
    parse: (url: string, body: string): RobotsRules | null => {
      let parsed: ReturnType<typeof robotsParser>;

      try {
        parsed = robotsParser(url, body);
      } catch {
        return null;
      }

      return {
        allows: (target: string, userAgent: string): boolean | null => {
          const allowed = parsed.isAllowed(target, userAgent);

          return allowed === undefined ? null : allowed;
        },
        crawlDelaySeconds: (userAgent: string): number | null => {
          const seconds = parsed.getCrawlDelay(userAgent);

          return seconds === undefined || !Number.isFinite(seconds) ? null : seconds;
        },
      };
    },
  };
}
