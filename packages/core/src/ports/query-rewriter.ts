import type { AppError } from "../domain/errors.js";
import type { Result } from "../domain/result.js";

/**
 * One research question, turned into the queries a search engine will be asked.
 *
 * The port exists even though today's implementation is a pure function,
 * because the interesting property is not how the rewrite is computed — it is
 * that everything downstream sees the same guarantees. A rewriter is
 * deterministic, returns between `REWRITE_BOUNDS.min` and `REWRITE_BOUNDS.max`
 * queries, and never repeats one: a run that fans out over these queries must
 * not pay for the same search twice.
 *
 * A model-backed rewriter (S2) may replace the deterministic one without
 * anything downstream noticing, as long as it keeps those three promises.
 */
export interface QueryRewriter {
  /** The sub-queries for `question`, in the order they should be searched. */
  rewrite(question: string): Result<readonly string[], AppError>;
}
