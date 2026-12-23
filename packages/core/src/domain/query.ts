import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";

/**
 * From one research question to the handful of strings a search engine can be
 * asked. This is the deterministic half of query rewriting: no model, no clock,
 * no I/O, so the same question rewrites to byte-identical queries every run and
 * a test can pin the exact strings.
 *
 * Two moves, in order. First the question loses its shell — "请问", "如何",
 * "What is" — because a search engine does not answer questions, it matches
 * terms. Then the remaining subject is expanded along a fixed set of angles
 * (definition, mechanism, latest, comparison, ...) so that a single question
 * becomes the breadth a research run needs. The bare subject stays as the first
 * query: the closest thing to what the user typed is often the best match.
 *
 * Angles are chosen from the language the subject was written in, because
 * "Node 22 sqlite 原理" and "Node 22 sqlite how it works" find different pages
 * and a run should not have to pick one.
 */

export interface RewritePolicy {
  /** How many sub-queries a rewrite may return, clamped to `REWRITE_BOUNDS`. */
  readonly maxQueries?: number;
}

/** The accepted size of a rewrite. Fewer than five is not breadth; more is noise. */
export const REWRITE_BOUNDS = { min: 5, max: 8 } as const;

export const DEFAULT_REWRITE_POLICY: Required<RewritePolicy> = {
  maxQueries: REWRITE_BOUNDS.max,
};

/**
 * Openers that select nothing. Each pattern matches at the start only and
 * consumes its own trailing punctuation, so peeling can repeat: "请问如何…"
 * loses "请问" on one pass and "如何" on the next.
 */
const LEAD_PATTERNS: readonly RegExp[] = [
  /^(?:请问|请帮我|请|帮我|帮忙|我想知道|我想了解|想知道|介绍一下|解释一下|说明一下)[\s,，:：]*/u,
  /^(?:什么是|为何|为什么|怎么样|怎样|怎么|如何|哪些|哪个|多少|是否|能否)[\s,，:：]*/u,
  /^(?:what|which)\s+(?:is|are|was|were|does|do|did)\s+/iu,
  /^(?:what|why|how|which|who|when|where)\b[\s,]*/iu,
  /^(?:tell\s+me\s+about|explain)\b[\s,]*/iu,
  /^(?:is|are|does|do|did|can|could|should|would)\b[\s,]*/iu,
];

/** Trailing punctuation a question wears and a query should not. */
const TRAILING_PUNCTUATION = /[?？!！。.]+$/u;

/** The particles that turn a statement into a question and add no terms. */
const TRAILING_PARTICLES = /[吗呢]$/u;

const HAN = /\p{Script=Han}/u;

/**
 * The angles worth asking from, per language. Seven, so a subject plus its angles
 * fills the cap.
 *
 * One constant, two readers: this file expands them into queries, and a Plan
 * (ADR-0011) must name the angle it pursued from the same list, so the model
 * cannot invent a research dimension the deterministic path has never heard of.
 */
export const QUERY_ANGLES = {
  zh: ["定义", "原理", "最新进展", "对比", "优缺点", "数据", "案例"],
  en: ["explained", "how it works", "latest", "comparison", "pros and cons", "data", "case study"],
} as const;

/** Both languages in one list: the vocabulary a Plan's `dimension` is drawn from. */
export const ANGLE_TOKENS: readonly string[] = [...QUERY_ANGLES.zh, ...QUERY_ANGLES.en];

/** Whether `value` is one of the angles above — the only check a Plan's dimension needs. */
export function isAngleToken(value: unknown): value is string {
  return typeof value === "string" && ANGLE_TOKENS.includes(value);
}

const DIMENSIONS = QUERY_ANGLES;

function collapse(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** One pass of shell removal: the first lead that matches, or the subject unchanged. */
function peel(subject: string): string {
  for (const pattern of LEAD_PATTERNS) {
    const stripped = subject.replace(pattern, "");

    if (stripped !== subject) {
      return collapse(stripped);
    }
  }

  return subject;
}

/**
 * The part of a question that is worth searching for: shell peeled off, wording
 * otherwise untouched. Case is preserved — lowercasing "Node 22" would lose
 * nothing, but lowercasing a product name can.
 */
export function canonicalSubject(question: string): string {
  let subject = collapse(question).replace(TRAILING_PUNCTUATION, "").trim();

  for (;;) {
    const next = peel(subject);

    if (next === subject) {
      break;
    }

    subject = next;
  }

  return subject.replace(TRAILING_PARTICLES, "").trim();
}

function clampCount(requested: number | undefined): number {
  const value = Math.trunc(requested ?? REWRITE_BOUNDS.max);

  if (!Number.isFinite(value)) {
    return REWRITE_BOUNDS.max;
  }

  return Math.min(REWRITE_BOUNDS.max, Math.max(REWRITE_BOUNDS.min, value));
}

/**
 * The sub-queries for one question, deduplicated and in a fixed order: the bare
 * subject first, then each angle in the order declared above.
 *
 * A question that is nothing but shell — "请问？" — is not a search, and saying
 * so here keeps every caller from having to guess.
 */
export function rewriteQuestion(
  question: string,
  policy: RewritePolicy = {},
): Result<readonly string[], AppError> {
  const subject = canonicalSubject(question);

  if (subject.length === 0) {
    return err(
      appError("E_INPUT_INVALID_VALUE", "the question has nothing left to search for", {
        reason: "empty_question",
      }),
    );
  }

  const dimensions = HAN.test(subject) ? DIMENSIONS.zh : DIMENSIONS.en;
  const max = clampCount(policy.maxQueries);
  const queries: string[] = [];
  const seen = new Set<string>();

  for (const query of [subject, ...dimensions.map((dimension) => `${subject} ${dimension}`)]) {
    if (seen.has(query)) {
      continue;
    }

    seen.add(query);
    queries.push(query);

    if (queries.length === max) {
      break;
    }
  }

  return ok(queries);
}
