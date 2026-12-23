import type { AppError } from "../domain/errors.js";
import type { TokenCounts } from "../domain/pricing.js";
import type { Result } from "../domain/result.js";

/**
 * A model, asked one thing. One method, on purpose: everything this build does
 * with a model is "here is a conversation, give me the next turn", and a port
 * with `summarise`, `classify` and `embed` on it would be a toolkit nobody asked
 * for (ADR-0015 keeps the implementations swappable — an openai adapter, a
 * scripted adapter, a replay).
 *
 * The port reports tokens, never money: pricing is `domain/pricing.ts` and it is
 * applied once, at settlement, so a call whose price is computed twice cannot
 * disagree with itself (ADR-0009).
 */
export interface LlmMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface LlmRequest {
  /** The conversation so far, system first. The adapter sends them in order. */
  readonly messages: readonly LlmMessage[];
  /** How long this one call may take. The adapter's own ceiling applies when absent. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface LlmCompletion {
  /** The assistant's turn, verbatim — no trimming, no unwrapping of code fences. */
  readonly text: string;
  /** What the provider said it cost, in tokens. Priced by the caller. */
  readonly tokens: TokenCounts;
}

/**
 * Every failure is one of three codes, because they are the three things a
 * caller does differently: a rate limit and a timeout are retried after a wait, a
 * schema failure is retried once with the rejection quoted back (ADR-0007's retry
 * classes), and nothing else is retried at all.
 */
export interface LlmPort {
  complete(request: LlmRequest): Promise<Result<LlmCompletion, AppError>>;
}
