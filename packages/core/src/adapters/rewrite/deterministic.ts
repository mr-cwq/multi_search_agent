import { rewriteQuestion } from "../../domain/query.js";
import type { RewritePolicy } from "../../domain/query.js";
import type { QueryRewriter } from "../../ports/query-rewriter.js";

/**
 * The rewriting rules, behind the port.
 *
 * The rules themselves are domain code — pure, tested, no dependencies — and
 * this file only exists so that the port has an implementation the composition
 * root can construct without importing the domain's function directly. When S2
 * adds a model-backed rewriter, callers switch implementations and nothing else
 * changes.
 */
export function createDeterministicRewriter(policy: RewritePolicy = {}): QueryRewriter {
  return {
    rewrite: (question: string) => rewriteQuestion(question, policy),
  };
}
