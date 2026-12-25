import { APP_ERROR_CODES, categoryOf, type AppErrorCode } from "@msa/core/browser";
import type { z } from "zod";

import type { Failure } from "./failure";

/**
 * The one place a response becomes a value or a failure.
 *
 * Two decisions are load-bearing:
 *
 * - **Every body is untrusted input.** A 200 is a claim, not a fact: the payload is
 *   parsed with the same schema the producer validates with, and a disagreement is a
 *   `contract` failure rather than an exception a component would have to catch.
 * - **`fetch` is injected.** The client is a function of its transport, so the three
 *   failure kinds are tested by passing a function that refuses, hangs, or lies —
 *   not by replacing a global and remembering to put it back.
 *
 * Nothing here throws for an expected condition, and nothing here imports React.
 */

/** Exactly the shape the client uses, so a fake is a function and not a mock. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface RequestOptions {
  /** Cancels this request; an abort is reported as `unreachable/cancelled`. */
  readonly signal?: AbortSignal;
  /** Overrides the client's default deadline for this call. */
  readonly timeoutMs?: number;
}

export type Loaded<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: Failure };

export interface Client {
  readonly get: <T>(
    path: string,
    schema: z.ZodType<T>,
    options?: RequestOptions,
  ) => Promise<Loaded<T>>;
}

export interface ClientOptions {
  readonly fetch: FetchLike;
  /** How long a request may take before it is a `timeout` rather than an answer. */
  readonly timeoutMs?: number;
  /** Prefixed to every path; empty by default because the page is same-origin. */
  readonly origin?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** How many field paths a contract failure carries. Enough to diagnose, not a dump. */
const MAX_ISSUES = 5;

/**
 * What an attempt produced, including the one fact a `catch` would lose: whether the
 * deadline fired or the caller walked away. Both arrive as an `AbortError`, and the
 * page must not tell a person their request timed out when they cancelled it.
 */
type Attempt<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "failed"; readonly error: unknown; readonly timedOut: boolean };

async function withDeadline<T>(
  timeoutMs: number,
  external: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<Attempt<T>> {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const forward = (): void => {
    controller.abort();
  };
  if (external?.aborted === true) {
    // An already-aborted signal never fires again, so waiting for the event would
    // leave the caller's cancellation invisible until the deadline.
    controller.abort();
  } else {
    external?.addEventListener("abort", forward, { once: true });
  }

  try {
    return { kind: "value", value: await work(controller.signal) };
  } catch (error) {
    return { kind: "failed", error, timedOut };
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", forward);
  }
}

function knownCode(value: unknown): AppErrorCode | null {
  return typeof value === "string" && (APP_ERROR_CODES as readonly string[]).includes(value)
    ? (value as AppErrorCode)
    : null;
}

/** Reads `{ error: { code, message } }` or `{ code, message }`; `null` if neither. */
function errorBodyOf(body: unknown): { code: AppErrorCode | null; message: string } {
  if (typeof body !== "object" || body === null) {
    return { code: null, message: "" };
  }

  const inner =
    "error" in body && typeof body.error === "object" && body.error !== null ? body.error : body;
  const code = knownCode("code" in inner ? inner.code : undefined);
  const message = "message" in inner && typeof inner.message === "string" ? inner.message : "";

  return { code, message };
}

function unreachableFailure(
  attempt: { readonly error: unknown; readonly timedOut: boolean },
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Failure {
  if (attempt.timedOut) {
    return {
      kind: "unreachable",
      reason: "timeout",
      message: `API 在 ${String(timeoutMs)}ms 内没有回答`,
    };
  }
  if (signal?.aborted === true) {
    return { kind: "unreachable", reason: "cancelled", message: "请求被取消" };
  }

  // The transport's own words ("fetch failed", "Failed to fetch") say nothing a
  // reader can act on, and differ per engine; the sentence stays one sentence.
  return { kind: "unreachable", reason: "refused", message: "连不上这台机器的 API" };
}

export function createClient(options: ClientOptions): Client {
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const origin = options.origin ?? "";

  /** `text` may be a body that is not JSON, which is a contract failure like any other. */
  function parseBody(
    text: string,
  ): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly issue: string } {
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      return { ok: false, issue: `body is not JSON (${reason})` };
    }
  }

  async function get<T>(
    path: string,
    schema: z.ZodType<T>,
    requestOptions: RequestOptions = {},
  ): Promise<Loaded<T>> {
    const timeoutMs = requestOptions.timeoutMs ?? defaultTimeoutMs;
    const attempt = await withDeadline(timeoutMs, requestOptions.signal, (signal) =>
      options.fetch(`${origin}${path}`, {
        signal,
        headers: { accept: "application/json" },
      }),
    );

    if (attempt.kind === "failed") {
      // A rejected fetch is never a contract failure: nothing was read, so nothing
      // about a shape was learned.
      return {
        ok: false,
        failure: unreachableFailure(attempt, requestOptions.signal, timeoutMs),
      };
    }

    const response = attempt.value;
    // The body of an error response is read the same way as a success body: as
    // untrusted input. A 404 whose body is HTML is a refused request with no code.
    const text = await response.text().catch(() => "");
    const body = parseBody(text);

    if (!response.ok) {
      const parsed = body.ok ? errorBodyOf(body.value) : { code: null, message: "" };

      return {
        ok: false,
        failure: {
          kind: "refused",
          status: response.status,
          code: parsed.code,
          category: parsed.code === null ? null : categoryOf(parsed.code),
          message: parsed.message,
        },
      };
    }

    if (!body.ok) {
      return {
        ok: false,
        failure: { kind: "contract", message: body.issue, issues: [body.issue] },
      };
    }

    const parsed = schema.safeParse(body.value);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, MAX_ISSUES)
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`);

      return {
        ok: false,
        failure: {
          kind: "contract",
          message: issues[0] ?? "the response did not match the schema",
          issues,
        },
      };
    }

    return { ok: true, value: parsed.data };
  }

  return { get };
}
