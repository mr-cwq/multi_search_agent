import { fetch } from "undici";

import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { LlmCompletion, LlmMessage, LlmPort } from "../../ports/llm.js";

/**
 * The OpenAI-compatible chat adapter. One POST, one turn back.
 *
 * The transport is injectable because the interesting part of this file is the
 * mapping — which failure becomes which code — and a suite that proved it through
 * a socket would be testing the network's patience rather than the mapping.
 *
 * The mapping, and why each row is the only defensible one:
 *
 * - `429` is `E_LLM_RATE_LIMIT`: wait and try again, which is what the retry
 *   class for a transport failure does.
 * - A thrown transport, an aborted signal, a `408`, a `425`, or any `5xx` is
 *   `E_LLM_TIMEOUT`: in every one of those the model did not answer, which is the
 *   one thing this code means. The upstream status rides along in `details`.
 * - A `2xx` whose body is not the envelope, or which reports no token counts, is
 *   `E_LLM_SCHEMA`: we cannot read the answer, and a completion we cannot count
 *   must not be priced at zero (ADR-0009).
 * - Any other status is `E_INPUT_INVALID`: a rejected key or a wrong path. Those
 *   are deployment mistakes, and retrying them spends money to be told the same
 *   thing twice.
 */

export interface LlmHttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal?: AbortSignal;
}

export interface LlmHttpResponse {
  /** The status of the final hop, redirects already followed by the transport. */
  readonly status: number;
  readonly text: string;
}

/** Sends one request. The default dials the network; a test hands over a fixture. */
export type LlmTransport = (request: LlmHttpRequest) => Promise<LlmHttpResponse>;

export interface OpenAiLlmOptions {
  readonly apiKey: string;
  /** Including the version path: `https://api.openai.com/v1`. */
  readonly baseUrl: string;
  readonly model: string;
  /** Ceiling for one call. A runaway request is a budget leak, not just a slow one. */
  readonly timeoutMs?: number;
  readonly transport?: LlmTransport;
}

export const DEFAULT_LLM_TIMEOUT_MS = 60_000;

/** The envelope this build reads. Anything else is a schema failure, not a guess. */
interface CompletionEnvelope {
  readonly choices?: readonly { readonly message?: { readonly content?: unknown } }[];
  readonly usage?: { readonly prompt_tokens?: unknown; readonly completion_tokens?: unknown };
}

const NETWORK_FAILURES = new Set(["AbortError", "TimeoutError", "UND_ERR_CONNECT_TIMEOUT"]);

const undiciTransport: LlmTransport = async (request) => {
  const response = await fetch(request.url, {
    method: "POST",
    headers: request.headers,
    body: request.body,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });

  return { status: response.status, text: await response.text() };
};

function timeoutOf(reason: string): AppError {
  return appError("E_LLM_TIMEOUT", `the model did not answer: ${reason}`, { reason });
}

function schemaFailure(message: string, details: Record<string, string> = {}): AppError {
  return appError("E_LLM_SCHEMA", message, { reason: "llm_schema", ...details });
}

function statusOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("name" in error)) {
    return undefined;
  }

  return typeof error.name === "string" ? error.name : undefined;
}

function readOnce(text: string, status: number): Result<LlmCompletion, AppError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return err(schemaFailure(`the completion body is not JSON (status ${String(status)})`, { status: String(status) }));
  }

  if (typeof parsed !== "object" || parsed === null) {
    return err(schemaFailure("the completion body is not an object", { status: String(status) }));
  }

  const envelope = parsed as CompletionEnvelope;
  const content = envelope.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    return err(schemaFailure("the completion has no choices[0].message.content", { status: String(status) }));
  }

  const input = envelope.usage?.prompt_tokens;
  const output = envelope.usage?.completion_tokens;
  if (!Number.isInteger(input) || !Number.isInteger(output)) {
    // No counts, no price. Returning zero here would be a free call in the ledger.
    return err(
      schemaFailure("the completion reports no usage.prompt_tokens/completion_tokens", {
        status: String(status),
      }),
    );
  }

  return ok({ text: content, tokens: { inputTokens: input as number, outputTokens: output as number } });
}

export function createOpenAiLlmPort(options: OpenAiLlmOptions): LlmPort {
  const transport = options.transport ?? undiciTransport;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const url = `${options.baseUrl.replace(/\/+$/u, "")}/chat/completions`;

  return {
    complete: async (request): Promise<Result<LlmCompletion, AppError>> => {
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal =
        request.signal === undefined ? deadline : AbortSignal.any([request.signal, deadline]);
      const messages: readonly LlmMessage[] = request.messages;

      let response: LlmHttpResponse;
      try {
        response = await transport({
          url,
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: options.model,
            messages,
            // The plan wants one JSON object, and a temperature above zero is a
            // second source of variety this build does not want to explain.
            temperature: 0,
          }),
          signal,
        });
      } catch (error) {
        const name = statusOf(error);

        // An abort is the caller giving up (E_CANCELLED) or our own deadline;
        // a socket that never connected is the deadline's problem too.
        if (request.signal?.aborted === true) {
          return err(appError("E_CANCELLED", "the model call was cancelled", { reason: "cancelled" }));
        }

        return err(
          timeoutOf(
            name !== undefined && NETWORK_FAILURES.has(name)
              ? `timed out after ${String(timeoutMs)}ms`
              : error instanceof Error
                ? error.message
                : String(error),
          ),
        );
      }

      if (response.status === 429) {
        return err(
          appError("E_LLM_RATE_LIMIT", "the model provider is rate limiting this key", {
            status: "429",
          }),
        );
      }

      if (response.status === 408 || response.status === 425 || response.status >= 500) {
        return err(
          appError("E_LLM_TIMEOUT", `the model did not answer: the provider answered ${String(response.status)}`, {
            reason: "upstream_status",
            status: String(response.status),
          }),
        );
      }

      if (response.status < 200 || response.status >= 300) {
        return err(
          appError(
            "E_INPUT_INVALID",
            `the model endpoint refused the call with ${String(response.status)}; check MSA_LLM_API_KEY and MSA_BASE_URL`,
            { reason: "rejected_call", status: String(response.status) },
          ),
        );
      }

      return readOnce(response.text, response.status);
    },
  };
}
