import { request } from "undici";
import { z } from "zod";

import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { SearchHit } from "../../domain/search-hit.js";
import type { SearchOptions, SearchPort } from "../../ports/search.js";

/**
 * Brave's web search, behind SearchPort.
 *
 * The vendor's wire format stops at this file: the JSON schema below is the only
 * place that knows Brave's field names, and nothing above `ports` ever sees
 * `web.results` or `page_age`. That is deliberate — swapping the provider is
 * meant to be a new adapter and a line in the composition root, not a migration.
 *
 * The transport is injected rather than imported so that a recorded response can
 * be replayed in a test. `fetchJson` is the production one; a cassette is a
 * function. The point of injection is not testability for its own sake: the
 * mapping from a provider's answers to `SearchHit` is where the interesting
 * mistakes live, and they should be assertable without a network or a key.
 */

/** One HTTP exchange, already parsed. `body` is `undefined` when the bytes were not JSON. */
export interface JsonRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface JsonReply {
  readonly status: number;
  readonly body: unknown;
}

export type JsonFetch = (request: JsonRequest) => Promise<JsonReply>;

export interface BraveSearchOptions {
  readonly apiKey: string;
  /** Defaults to Brave's public web-search endpoint; overridable for a proxy. */
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  /** The transport. Defaults to undici; a test passes a cassette. */
  readonly json?: JsonFetch;
}

export const DEFAULT_BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
export const DEFAULT_BRAVE_TIMEOUT_MS = 10_000;
export const DEFAULT_BRAVE_LIMIT = 10;
/** Brave's own ceiling for one response. */
export const MAX_BRAVE_LIMIT = 20;

/**
 * The part of the answer we use. `loose` at every level because a provider adds
 * fields freely and a stricter object would turn an added field into an outage.
 *
 * `web` is optional: Brave omits it when a query matched nothing, which is an
 * empty search rather than a broken one.
 */
const BraveHitSchema = z.looseObject({
  url: z.string(),
  title: z.string(),
  description: z.string().optional(),
  /** ISO 8601 publication time of the page, when the index knows it. */
  page_age: z.string().optional(),
});

const BraveResponseSchema = z.looseObject({
  web: z
    .looseObject({
      results: z.array(z.unknown()).optional(),
    })
    .optional(),
});

function timedOut(timeoutMs: number): AppError {
  return appError("E_SEARCH_TIMEOUT", `the search did not answer within ${String(timeoutMs)}ms`, {
    reason: "timeout",
    timeout_ms: String(timeoutMs),
  });
}

function cancelled(): AppError {
  return appError("E_CANCELLED", "the search was cancelled", { reason: "cancelled" });
}

/**
 * A function because `aborted` is readonly: asking inline narrows it to the
 * value it had before the await, and the whole point of asking again afterwards
 * is that the caller may have stopped in the meantime.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function quota(status: number): AppError {
  return appError("E_SEARCH_QUOTA", "the search provider refused: plan exhausted or throttled", {
    reason: "http_error",
    status: String(status),
  });
}

function failed(status: number, why: string): AppError {
  return appError("E_SEARCH_FAILED", `the search failed: ${why}`, {
    reason: "http_error",
    status: String(status),
  });
}

/**
 * Brave dates a page with `page_age`, an ISO 8601 timestamp. A hit whose date
 * cannot be read is kept with `null`: the page is still worth fetching, and the
 * tests for this are the ones that would otherwise never be written.
 */
function publishedAtOf(pageAge: string | undefined): number | null {
  if (pageAge === undefined) {
    return null;
  }

  const parsed = Date.parse(pageAge);

  return Number.isFinite(parsed) ? parsed : null;
}

function toHit(raw: unknown): SearchHit | null {
  const parsed = BraveHitSchema.safeParse(raw);

  if (!parsed.success) {
    return null;
  }

  const { url, title, description, page_age: pageAge } = parsed.data;

  return {
    url,
    title,
    snippet: description ?? "",
    publishedAt: publishedAtOf(pageAge),
  };
}

/**
 * The production transport: one GET, body read as text, parsed if it is JSON.
 *
 * Exported because recording needs to wrap the real transport rather than
 * restate it — a cassette of a transport that is not the one in production
 * would be a cassette of a different program.
 */
export const braveJsonFetch: JsonFetch = async (jsonRequest: JsonRequest): Promise<JsonReply> => {
  const response = await request(jsonRequest.url, {
    method: "GET",
    headers: jsonRequest.headers,
    signal: jsonRequest.signal,
  });

  const text = await response.body.text();

  try {
    return { status: response.statusCode, body: JSON.parse(text) as unknown };
  } catch {
    return { status: response.statusCode, body: undefined };
  }
};

function clampLimit(limit: number | undefined): number {
  const value = Math.trunc(limit ?? DEFAULT_BRAVE_LIMIT);

  if (!Number.isFinite(value)) {
    return DEFAULT_BRAVE_LIMIT;
  }

  return Math.min(MAX_BRAVE_LIMIT, Math.max(1, value));
}

export function createBraveSearchPort(options: BraveSearchOptions): SearchPort {
  const endpoint = options.endpoint ?? DEFAULT_BRAVE_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BRAVE_TIMEOUT_MS;
  const transport = options.json ?? braveJsonFetch;

  return {
    async search(
      query: string,
      searchOptions: SearchOptions = {},
    ): Promise<Result<readonly SearchHit[], AppError>> {
      const caller = searchOptions.signal;

      if (isAborted(caller)) {
        return err(cancelled());
      }

      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = caller === undefined ? deadline : AbortSignal.any([caller, deadline]);
      const url = new URL(endpoint);
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(clampLimit(searchOptions.limit)));

      let reply: JsonReply;

      try {
        reply = await transport({
          url: url.toString(),
          headers: {
            accept: "application/json",
            "x-subscription-token": options.apiKey,
          },
          signal,
        });
      } catch (cause) {
        // Which of the two aborts it was decides the code: a caller who stopped
        // asking is not a provider that failed to answer.
        if (isAborted(caller)) {
          return err(cancelled());
        }

        if (signal.aborted) {
          return err(timedOut(timeoutMs));
        }

        const detail = cause instanceof Error ? cause.message : String(cause);

        return err(failed(0, `the transport threw: ${detail}`));
      }

      if (reply.status === 429) {
        return err(quota(reply.status));
      }

      if (reply.status < 200 || reply.status >= 300) {
        return err(failed(reply.status, `the provider answered ${String(reply.status)}`));
      }

      if (reply.body === undefined) {
        return err(failed(reply.status, "the body was not JSON"));
      }

      const parsed = BraveResponseSchema.safeParse(reply.body);

      if (!parsed.success) {
        return err(failed(reply.status, "the body is not a web-search response"));
      }

      const results = parsed.data.web?.results ?? [];
      const hits: SearchHit[] = [];

      for (const result of results) {
        const hit = toHit(result);

        if (hit !== null) {
          hits.push(hit);
        }
      }

      return ok(hits);
    },
  };
}
