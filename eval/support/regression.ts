import { readFileSync } from "node:fs";
import { join } from "node:path";

import { appError } from "@msa/core";
import type { AppError, Result } from "@msa/core";
import { err, ok } from "@msa/core";

/**
 * The regression set, as read from `eval/regression.json`.
 *
 * The file is data a person edits, so it is validated at the point of use and
 * with opinions encoded rather than assumed. Two of those opinions are the
 * ticket's: a question carries an `minEvidence` floor, and a floor below the
 * default has to be explained by a `why`. A lowered bar without a reason is
 * exactly the quiet drift the eval exists to prevent, so it is a parse failure
 * here instead of a number somebody notices a year later.
 */

export const KINDS = [
  "fact",
  "multi-hop",
  "recency",
  "chinese",
  "english",
  "robots-sensitive",
] as const;

export type QuestionKind = (typeof KINDS)[number];

export interface QuestionSpec {
  readonly id: string;
  readonly question: string;
  readonly kind: QuestionKind;
  /**
   * The sub-queries the question is searched with — the set's stand-in for a
   * plan. Required: the eval measures `retrieve` following a plan, and a question
   * that fell back to the rewriter would be measuring the old path while looking
   * identical in the report.
   */
  readonly queries: readonly string[];
  readonly minEvidence: number;
  /** Required whenever `minEvidence` is below the set's default. */
  readonly why?: string;
  readonly minFetchSuccessRate: number;
  readonly maxAvgPageBytes: number;
  /** The corpus pages this question was recorded against. */
  readonly sources: readonly string[];
}

export interface RegressionSet {
  readonly defaults: {
    readonly minEvidence: number;
    readonly minFetchSuccessRate: number;
    readonly maxAvgPageBytes: number;
  };
  readonly questions: readonly QuestionSpec[];
}

type Raw = Record<string, unknown>;

function asObject(value: unknown, where: string): Result<Raw, AppError> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return err(appError("E_INPUT_INVALID_VALUE", `${where} is not an object`));
  }

  return ok(value as Raw);
}

function asString(value: unknown, where: string): Result<string, AppError> {
  if (typeof value !== "string" || value.trim() === "") {
    return err(appError("E_INPUT_INVALID_VALUE", `${where} is not a non-empty string`));
  }

  return ok(value);
}

function asNumber(value: unknown, where: string, min: number): Result<number, AppError> {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    return err(appError("E_INPUT_INVALID_VALUE", `${where} is not a number ≥ ${String(min)}`));
  }

  return ok(value);
}

function parseQuestion(
  raw: unknown,
  index: number,
  defaultFloor: number,
): Result<QuestionSpec, AppError> {
  const where = `questions[${String(index)}]`;
  const object = asObject(raw, where);

  if (!object.ok) {
    return object;
  }

  const id = asString(object.value["id"], `${where}.id`);
  if (!id.ok) {
    return id;
  }

  const question = asString(object.value["question"], `${where}.question`);
  if (!question.ok) {
    return question;
  }

  const kind = asString(object.value["kind"], `${where}.kind`);
  if (!kind.ok) {
    return kind;
  }

  const minEvidence = asNumber(object.value["minEvidence"], `${where}.minEvidence`, 1);
  if (!minEvidence.ok) {
    return minEvidence;
  }

  const rate = asNumber(object.value["minFetchSuccessRate"], `${where}.minFetchSuccessRate`, 0);
  if (!rate.ok) {
    return rate;
  }

  const bytes = asNumber(object.value["maxAvgPageBytes"], `${where}.maxAvgPageBytes`, 1);
  if (!bytes.ok) {
    return bytes;
  }

  if (!(KINDS as readonly string[]).includes(kind.value)) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `${where}.kind "${kind.value}" is not one of ${KINDS.join(", ")}`),
    );
  }

  if (rate.value > 1) {
    return err(appError("E_INPUT_INVALID_VALUE", `${where}.minFetchSuccessRate must not exceed 1`));
  }

  const why = object.value["why"];

  if (minEvidence.value < defaultFloor) {
    if (typeof why !== "string" || why.trim() === "") {
      return err(
        appError(
          "E_INPUT_INVALID_VALUE",
          `${where}.minEvidence is ${String(minEvidence.value)}, below the default ${String(defaultFloor)}, and needs a why`,
        ),
      );
    }
  }

  const sources = object.value["sources"];

  if (!Array.isArray(sources) || sources.length === 0) {
    return err(appError("E_INPUT_INVALID_VALUE", `${where}.sources is not a non-empty array`));
  }

  const queries = object.value["queries"];

  if (!Array.isArray(queries) || queries.length === 0) {
    return err(appError("E_INPUT_INVALID_VALUE", `${where}.queries is not a non-empty array`));
  }

  const asked: string[] = [];
  for (const [at, query] of queries.entries()) {
    const parsed = asString(query, `${where}.queries[${String(at)}]`);

    if (!parsed.ok) {
      return parsed;
    }

    // A blank query is not a small query: it spends a search exchange and asks
    // the provider nothing, so it would quietly weaken the recording.
    if (parsed.value.trim() === "") {
      return err(appError("E_INPUT_INVALID_VALUE", `${where}.queries[${String(at)}] is blank`));
    }

    asked.push(parsed.value);
  }

  return ok({
    id: id.value,
    question: question.value,
    kind: kind.value as QuestionKind,
    queries: asked,
    minEvidence: minEvidence.value,
    ...(typeof why === "string" ? { why } : {}),
    minFetchSuccessRate: rate.value,
    maxAvgPageBytes: bytes.value,
    sources: sources.map((source, at) => {
      const parsed = asString(source, `${where}.sources[${String(at)}]`);

      return parsed.ok ? parsed.value : "";
    }),
  });
}

export function parseRegression(raw: unknown): Result<RegressionSet, AppError> {
  const root = asObject(raw, "regression");

  if (!root.ok) {
    return root;
  }

  const defaults = asObject(root.value["defaults"], "defaults");

  if (!defaults.ok) {
    return defaults;
  }

  const floor = asNumber(defaults.value["minEvidence"], "defaults.minEvidence", 1);
  if (!floor.ok) {
    return floor;
  }

  const rate = asNumber(defaults.value["minFetchSuccessRate"], "defaults.minFetchSuccessRate", 0);
  if (!rate.ok) {
    return rate;
  }

  const bytes = asNumber(defaults.value["maxAvgPageBytes"], "defaults.maxAvgPageBytes", 1);
  if (!bytes.ok) {
    return bytes;
  }

  const list = root.value["questions"];

  if (!Array.isArray(list) || list.length === 0) {
    return err(appError("E_INPUT_INVALID_VALUE", "questions is not a non-empty array"));
  }

  const questions: QuestionSpec[] = [];
  const seen = new Set<string>();

  for (const [index, item] of list.entries()) {
    const parsed = parseQuestion(item, index, floor.value);

    if (!parsed.ok) {
      return parsed;
    }

    if (seen.has(parsed.value.id)) {
      return err(appError("E_INPUT_INVALID_VALUE", `question id "${parsed.value.id}" repeats`));
    }

    if (parsed.value.sources.some((source) => source === "")) {
      return err(appError("E_INPUT_INVALID_VALUE", `${parsed.value.id} has an empty source`));
    }

    seen.add(parsed.value.id);
    questions.push(parsed.value);
  }

  return ok({
    defaults: {
      minEvidence: floor.value,
      minFetchSuccessRate: rate.value,
      maxAvgPageBytes: bytes.value,
    },
    questions,
  });
}

/** The set as committed. Throws on a malformed file: a broken eval is not a warning. */
export function loadRegression(repoRoot: string): RegressionSet {
  const raw: unknown = JSON.parse(readFileSync(join(repoRoot, "eval", "regression.json"), "utf8"));
  const parsed = parseRegression(raw);

  if (!parsed.ok) {
    throw new Error(`${parsed.error.code}: ${parsed.error.message}`);
  }

  return parsed.value;
}
