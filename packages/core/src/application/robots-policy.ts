import type { AppError } from "../domain/errors.js";
import { appError } from "../domain/errors.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { Clock } from "../ports/clock.js";
import type { FetchPort, FetchTarget } from "../ports/fetch.js";
import type { RobotsParser, RobotsRules } from "../ports/robots.js";

import { fetchPage } from "./fetch-page.js";

/**
 * Whether robots.txt lets us ask a host, decided once per host and remembered.
 *
 * The file is fetched through the same address guard as any page: `resolve` is
 * the caller's `resolveTarget`, so a robots.txt that redirects into a private
 * network is refused exactly like a page that does, and that refusal is never
 * cached as permission. A hijacked robots.txt is an SSRF bypass precisely
 * because it is fetched by code that trusts it more than it trusts a page.
 *
 * What each answer means:
 *
 * - **Parsed** — the rules decide, and are kept for `ttlMs`.
 * - **404/410/other 4xx** — there is no robots.txt; everything is allowed, kept
 *   for `ttlMs`. This is the standard reading and the reason a site without the
 *   file is not penalised.
 * - **Served with a type that is not text** — the file is not a robots.txt;
 *   treated as absent, kept for `ttlMs`.
 * - **5xx, timeout, connection refused** — we do not know, so we do not go:
 *   the target is skipped as `robots_unavailable`, and the answer is kept for
 *   `retryMs` only, so a blip costs a minute rather than an hour.
 * - **Refused by the address guard** — neither allowed nor remembered: the
 *   refusal itself is returned, and it is what the run records.
 */

/** The verdict for one URL, before it is turned into a skip or a fetch. */
export type RobotsVerdict =
  | { readonly allowed: true; readonly crawlDelayMs: number | null }
  | {
      readonly allowed: false;
      readonly reason: "robots_disallowed" | "robots_unavailable";
      readonly detail: string;
    };

/** The verdict, plus whether answering it cost a request this time. */
export type RobotsAnswer = RobotsVerdict & { readonly fromCache: boolean };

export interface RobotsPolicyOptions {
  readonly port: FetchPort;
  /** The same validation the page would go through; here it guards robots.txt. */
  readonly resolve: (url: string) => Promise<Result<FetchTarget, AppError>>;
  readonly parser: RobotsParser;
  readonly clock: Clock;
  /**
   * The name we give the host, and the name it matches `User-agent:` lines
   * against. Passed in rather than defaulted so it cannot drift from the header
   * the adapter actually sends.
   */
  readonly userAgent: string;
  /** How long a decided answer stands. One hour. */
  readonly ttlMs?: number;
  /** How long an undecidable answer stands. One minute. */
  readonly retryMs?: number;
  /** robots.txt is small; a host that cannot say it quickly does not get long. */
  readonly timeoutMs?: number;
}

export const DEFAULT_ROBOTS_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_ROBOTS_RETRY_MS = 60 * 1000;
export const DEFAULT_ROBOTS_TIMEOUT_MS = 10_000;

export interface RobotsPolicy {
  check(target: FetchTarget, signal?: AbortSignal): Promise<Result<RobotsAnswer, AppError>>;
  /** Origins currently remembered, for tests and for a run's own accounting. */
  remembered(): readonly string[];
  /** robots.txt requests actually made. A cache hit is not one. */
  fetched(): number;
}

interface Remembered {
  readonly verdict: RobotsVerdict;
  readonly expiresAt: number;
}

/** Blocked reasons that mean "do not deal with this host", not "no robots.txt". */
const NOT_A_ROBOTS_FILE = "unsupported_type";

function allowed(crawlDelayMs: number | null): RobotsVerdict {
  return { allowed: true, crawlDelayMs };
}

function disallowed(detail: string): RobotsVerdict {
  return { allowed: false, reason: "robots_disallowed", detail };
}

function unavailable(detail: string): RobotsVerdict {
  return { allowed: false, reason: "robots_unavailable", detail };
}

function crawlDelayOf(rules: RobotsRules, userAgent: string): number | null {
  const seconds = rules.crawlDelaySeconds(userAgent);

  // A negative or absurd delay is a typo, not an instruction; the policy's own
  // floor is the safer reading of a broken number.
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0 || seconds > 3600) {
    return null;
  }

  return Math.round(seconds * 1000);
}

export function createRobotsPolicy(options: RobotsPolicyOptions): RobotsPolicy {
  const ttlMs = options.ttlMs ?? DEFAULT_ROBOTS_TTL_MS;
  const retryMs = options.retryMs ?? DEFAULT_ROBOTS_RETRY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ROBOTS_TIMEOUT_MS;
  const cache = new Map<string, Remembered>();
  let fetched = 0;

  interface Decision {
    readonly verdict: RobotsVerdict;
    readonly ttlMs: number;
  }

  /** Fetches and parses, or explains why it could not. Never touches the cache. */
  async function decide(
    origin: string,
    target: FetchTarget,
    signal: AbortSignal | undefined,
  ): Promise<Result<Decision, AppError>> {
    const robotsUrl = `${origin}/robots.txt`;
    const resolved = await options.resolve(robotsUrl);

    if (!resolved.ok) {
      // Refused before a socket: the refusal is the answer, and it is not an
      // answer about this host's rules, so nothing is remembered.
      return resolved;
    }

    fetched += 1;

    const page = await fetchPage(options.port, resolved.value, {
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });

    if (!page.ok) {
      const error = page.error;

      if (error.code === "E_CANCELLED") {
        return err(error);
      }

      if (error.code === "E_FETCH_BLOCKED" && error.details?.["reason"] !== NOT_A_ROBOTS_FILE) {
        // A robots.txt that has to go through a private address, a bad port or
        // a redirect chain is not a robots.txt this run will honour; it is the
        // attack the guard exists for. Returned, never cached.
        return err(error);
      }

      if (error.code === "E_FETCH_BLOCKED") {
        // Served with a type that is not text at all: there are no rules here.
        return ok({ verdict: allowed(null), ttlMs });
      }

      const status = Number(error.details?.["status"]);

      if (error.code === "E_FETCH_FAILED" && status >= 400 && status < 500) {
        return ok({ verdict: allowed(null), ttlMs });
      }

      return ok({ verdict: unavailable(`robots.txt could not be read: ${error.message}`), ttlMs: retryMs });
    }

    const rules = options.parser.parse(resolved.value.url, page.value.text);

    if (rules === null) {
      return ok({ verdict: allowed(null), ttlMs });
    }

    const permitted = rules.allows(target.url, options.userAgent);

    if (permitted === false) {
      return ok({
        verdict: disallowed(`robots.txt disallows ${target.url} for ${options.userAgent}`),
        ttlMs,
      });
    }

    return ok({ verdict: allowed(crawlDelayOf(rules, options.userAgent)), ttlMs });
  }

  async function check(
    target: FetchTarget,
    signal?: AbortSignal,
  ): Promise<Result<RobotsAnswer, AppError>> {
    const origin = new URL(target.url).origin;
    const remembered = cache.get(origin);

    if (remembered !== undefined && remembered.expiresAt > options.clock.now()) {
      return ok({ ...remembered.verdict, fromCache: true });
    }

    const decided = await decide(origin, target, signal);

    if (!decided.ok) {
      return decided;
    }

    cache.set(origin, {
      verdict: decided.value.verdict,
      expiresAt: options.clock.now() + decided.value.ttlMs,
    });

    return ok({ ...decided.value.verdict, fromCache: false });
  }

  return {
    check,
    remembered: () => [...cache.keys()],
    fetched: () => fetched,
  };
}

/** The error a skip is recorded from, for the two refusal reasons. */
export function robotsSkipError(target: FetchTarget, verdict: RobotsVerdict): AppError | null {
  if (verdict.allowed) {
    return null;
  }

  return appError("E_FETCH_BLOCKED", verdict.detail, {
    reason: verdict.reason,
    target: target.url,
  });
}
