import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { PLAN_BOUNDS } from "../domain/plan.js";
import type { Plan } from "../domain/plan.js";
import type { TokenCounts } from "../domain/pricing.js";
import { ANGLE_TOKENS } from "../domain/query.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";
import type { RunDegradedPayload } from "../domain/run-event.js";
import { parsePlan } from "../contracts/plan.js";
import type { LlmMessage, LlmPort } from "../ports/llm.js";
import type { QueryRewriter } from "../ports/query-rewriter.js";

/**
 * The first step of a run: ask a model what to search, and keep what it says.
 *
 * The plan owns the queries (ADR-0011). That is why the deterministic rewriter is
 * here — not as a second opinion, but as the stand-in for when planning cannot
 * produce a usable plan at all. A run that falls back does not fail: it says
 * `run.degraded{plan_degraded}` and continues with the rewriter's queries, because
 * a thinner run is worth more than no report.
 *
 * Two things this deliberately does not do:
 *
 * - It does not retry transport failures. A rate limit or a timeout is the
 *   scheduler's retry (ADR-0007's classes, decided by #36); retrying here would
 *   put a second retry loop underneath the one that charges for attempts.
 * - It does not price anything. It reports the tokens it spent, per attempt, and
 *   the caller settles them with `domain/pricing.ts` — a rejected answer was still
 *   paid for, so `spent` includes the attempt that was thrown away.
 */

export interface PlanResearchDeps {
  readonly llm: LlmPort;
  /** The fallback: what a run searches when no plan survived. */
  readonly rewriter: QueryRewriter;
  /**
   * The run was asked to stop. Planning is one model call, so this is the only
   * way a cancelled run stops paying for the call it already made.
   */
  readonly signal?: AbortSignal | undefined;
}

export interface PlanOutcome {
  /** Which of the two produced the queries, so the caller does not have to infer it. */
  readonly source: "plan" | "rewriter";
  /** The accepted plan, or `null` when the rewriter stood in. */
  readonly plan: Plan | null;
  /** What the first round should search, whichever source produced it. */
  readonly queries: readonly string[];
  /** The plan's angle, or `null` when there is no plan. */
  readonly dimension: string | null;
  /** The plan's outline, or empty when there is no plan. */
  readonly outline: readonly string[];
  /** Every turn paid for, in order, rejected ones included. */
  readonly spent: readonly TokenCounts[];
  /** The event to append, or `null` when the plan was accepted. */
  readonly degrade: RunDegradedPayload | null;
}

/** One repair attempt: a schema failure is answered once, never twice (ADR-0007). */
const REPAIR_ATTEMPTS = 1;

/**
 * The system prompt. Built from `ANGLE_TOKENS` and `PLAN_BOUNDS` rather than
 * retyped, so the vocabulary a model is offered and the vocabulary the contract
 * accepts cannot drift apart.
 */
export function planPrompt(): string {
  return [
    "You plan one web research run. Answer with a single JSON object and nothing else.",
    "",
    '{"queries": ["..."], "dimension": "...", "outline": ["..."]}',
    "",
    `queries: ${String(PLAN_BOUNDS.minQueries)} to ${String(PLAN_BOUNDS.maxQueries)} search queries, each a string a search engine can answer as written. No duplicates, no numbering.`,
    `dimension: the research angle you pursued, exactly one of: ${ANGLE_TOKENS.join(", ")}.`,
    `outline: ${String(PLAN_BOUNDS.minSections)} to ${String(PLAN_BOUNDS.maxSections)} section titles for the report, in the order they should appear.`,
    "",
    "The question may be in Chinese or English; answer in the language it is asked in.",
    "No prose, no code fence, no commentary.",
  ].join("\n");
}

/**
 * The model's turn as JSON. Models wrap objects in code fences and sometimes in a
 * sentence, so both are read; what is not read is a turn with no object in it.
 */
export function planAnswerOf(text: string): Result<unknown, AppError> {
  const trimmed = text.trim();
  const candidates = [trimmed];

  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(trimmed);
  if (fenced?.[1] !== undefined) {
    candidates.push(fenced[1].trim());
  }

  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    candidates.push(trimmed.slice(first, last + 1));
  }

  for (const candidate of candidates) {
    try {
      return ok(JSON.parse(candidate));
    } catch {
      // Try the next reading; the last one failing is the answer below.
    }
  }

  return err(
    appError("E_LLM_SCHEMA", "the plan is not JSON: the answer contained no object that parses", {
      reason: "plan_not_json",
    }),
  );
}

function repairMessage(rejection: AppError): string {
  return [
    "That answer was rejected:",
    rejection.message,
    "",
    "Answer again with a single JSON object and nothing else, following the rules exactly.",
    planPrompt(),
  ].join("\n");
}

export async function planResearch(
  question: string,
  deps: PlanResearchDeps,
): Promise<Result<PlanOutcome, AppError>> {
  const messages: LlmMessage[] = [
    { role: "system", content: planPrompt() },
    { role: "user", content: question },
  ];
  const spent: TokenCounts[] = [];

  for (let attempt = 0; attempt <= REPAIR_ATTEMPTS; attempt += 1) {
    const completion = await deps.llm.complete({
      messages,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });

    if (!completion.ok) {
      // Transport failures belong to the scheduler's retry, and a schema failure
      // below is the only one this loop answers itself.
      if (completion.error.code !== "E_LLM_SCHEMA") {
        return completion;
      }

      if (attempt === REPAIR_ATTEMPTS) {
        return rewriterStandsIn(question, deps, spent, completion.error);
      }

      messages.push({ role: "user", content: repairMessage(completion.error) });

      continue;
    }

    spent.push(completion.value.tokens);

    const answer = planAnswerOf(completion.value.text);
    const plan = answer.ok ? parsePlan(answer.value) : answer;

    if (plan.ok) {
      return ok({
        source: "plan",
        plan: plan.value,
        queries: plan.value.queries,
        dimension: plan.value.dimension,
        outline: plan.value.outline,
        spent,
        degrade: null,
      });
    }

    if (attempt === REPAIR_ATTEMPTS) {
      return rewriterStandsIn(question, deps, spent, plan.error);
    }

    // The rejected turn goes back verbatim so the model can see what it said,
    // followed by the rejection in the same conversation.
    messages.push({ role: "assistant", content: completion.value.text });
    messages.push({ role: "user", content: repairMessage(plan.error) });
  }

  // Unreachable: the loop returns on its last iteration.
  return err(appError("E_INTERNAL", "the plan loop ended without an answer"));
}

function rewriterStandsIn(
  question: string,
  deps: PlanResearchDeps,
  spent: readonly TokenCounts[],
  rejection: AppError,
): Result<PlanOutcome, AppError> {
  const rewritten = deps.rewriter.rewrite(question);
  if (!rewritten.ok) {
    return rewritten;
  }

  return ok({
    source: "rewriter",
    plan: null,
    queries: rewritten.value,
    dimension: null,
    outline: [],
    spent,
    degrade: {
      type: "run.degraded",
      reason: "plan_degraded",
      // Planning happens before the first round, so nothing has been searched yet.
      atRound: 0,
      detail: `no usable plan after ${String(spent.length)} turns (${rejection.message}); the deterministic rewriter stood in`,
    },
  });
}
