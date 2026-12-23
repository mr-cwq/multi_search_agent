import { z } from "zod";

import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { REPORT_BOUNDS } from "../domain/report.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

import { issuePath } from "./parse.js";

/**
 * A report answer as a contract: a title, and sections whose `body` is the prose
 * the support gate will later read sentence by sentence.
 *
 * What is checked here is shape, not truth. Whether a sentence is supported by
 * its citation is the gate's question (S3), and a contract that tried to answer it
 * would be a second, weaker judge of the same thing. What the contract does
 * refuse is the shapes that make the gate impossible: an empty section (nothing
 * to check), a duplicate heading (two anchors with one name), and a body with no
 * citation at all (a report that cannot cite is not a draft, it is an essay).
 *
 * The refusals are `E_LLM_SCHEMA`, because this shape comes from a model and the
 * repair loop (one retry) is what a schema failure is for.
 */

const heading = z.string().trim().min(1, "a section must have a title");

const section = z
  .object({
    title: heading,
    body: z
      .string()
      .trim()
      .min(1, "a section must have a body")
      .refine(
        (body) => /\[[^\s#\]]+#\d+\]/u.test(body),
        "a section must cite at least one passage, as [url#offset]",
      ),
  })
  .strict();

/** What a model's report answer must look like to be accepted at all. */
export const ReportAnswerSchema = z
  .object({
    title: z.string().trim().min(1, "a report must have a title"),
    sections: z
      .array(section)
      .min(REPORT_BOUNDS.minSections)
      .max(REPORT_BOUNDS.maxSections)
      .refine(
        (sections) => new Set(sections.map((entry) => entry.title)).size === sections.length,
        "two sections share a heading, so their anchors cannot be told apart",
      ),
  })
  .strict();

export interface ReportAnswer {
  readonly title: string;
  readonly sections: readonly { readonly title: string; readonly body: string }[];
}

function refuse(message: string, path: string): AppError {
  return appError(
    "E_LLM_SCHEMA",
    `the report does not match the contract${path === "" ? "" : ` at ${path}`}: ${message}`,
    { path, reason: "report_schema" },
  );
}

export function parseReportAnswer(input: unknown): Result<ReportAnswer, AppError> {
  const parsed = ReportAnswerSchema.safeParse(input);
  if (parsed.success) {
    return ok(parsed.data);
  }

  const first = parsed.error.issues[0];
  const path = issuePath(parsed.error);

  return err(refuse(first?.message ?? "invalid value", path));
}
