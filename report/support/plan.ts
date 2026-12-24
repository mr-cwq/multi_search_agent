import { citationOf } from "@msa/core";

import type { QuestionSpec } from "../../eval/support/regression.js";

/**
 * The two turns the scripted model gives one recorded question.
 *
 * The plan's queries are the question's own — the ones its cassette was recorded
 * against — so the run searches exactly what was recorded and the provider never
 * has to answer a query it has no exchange for. `dimension` follows the language
 * of the question, the way the deterministic rewriter does.
 *
 * The report cites the *recording's* passages: `expected.json` is what the run is
 * being judged against, so a report that cites something else has to fail instead
 * of grading its own homework.
 */

/** One prepared answer, in the shape the scripted adapter reads off disk (ADR-0015). */
export interface RecordedTurn {
  readonly text: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}

/**
 * What each turn claims to have cost in tokens.
 *
 * A scripted model still reports usage, and the usage is what the run is charged,
 * so these numbers are the run's price. They are sized like the calls they stand
 * for — a plan sees the question, a report sees a dozen passages — because a
 * fixture with absurd tokens would make the cost ceiling meaningless while still
 * passing it. Priced at gpt-4o-mini ($0.15/$0.60 per million) one run is about
 * nine hundred micro dollars, three hundred times under the ceiling.
 */
export const TURN_USAGE = {
  plan: { inputTokens: 180, outputTokens: 90 },
  report: { inputTokens: 3_200, outputTokens: 520 },
} as const;

const HAN = /\p{Script=Han}/u;

/** The plan for one recorded question: its own queries, an angle, and two headings. */
export function planAnswerFor(spec: QuestionSpec): RecordedTurn {
  return {
    text: JSON.stringify({
      queries: spec.queries,
      dimension: HAN.test(spec.question) ? "原理" : "how it works",
      outline: ["What the recording holds", "What it means"],
    }),
    usage: TURN_USAGE.plan,
  };
}

/**
 * The report, citing lines of the block the run builds.
 *
 * A script is written before the run, so it cannot know an evidence id — those are
 * derived from the passage at retrieval time. It *can* name block lines, which is
 * exactly what the prompt asks a model for: lines one to three are the first three
 * passages the run was shown, and the corroboration floor (eight passages) is why
 * they always exist. The suite then turns those lines back into `url#offset`
 * through the draft's own manifest, so a report that cites a page the run never
 * read still fails instead of grading its own homework.
 */
export function reportAnswerFor(spec: QuestionSpec): RecordedTurn {
  return {
    text: JSON.stringify({
      title: `Draft: ${spec.question}`,
      sections: [
        {
          title: "What the recording holds",
          claims: [
            { text: "The recorded pages still say what the cassette holds.", cites: [1, 2] },
            { text: "Each passage still sits where the recording put it.", cites: [3] },
          ],
        },
        {
          title: "What it means",
          claims: [{ text: "Nothing the recording quoted has moved since it was made.", cites: [1] }],
        },
      ],
    }),
    usage: TURN_USAGE.report,
  };
}

/**
 * The citation for the first passage of each distinct page, in recorded order.
 *
 * `citationOf` builds it, the same function the report's own body goes through: a
 * citation this suite spelled itself could agree with a report that spelled it the
 * same wrong way, and then neither would be citing anything.
 *
 * One per page is enough: every document that offered a passage is inside the
 * block `selectForReport` hands the model, so a citation drawn this way is text
 * the model was shown rather than a claim about the page. Three pages is the
 * breadth the corroboration floor already asks for.
 */
export function recordedIdentities(
  evidence: readonly { readonly url: string; readonly offset: number }[],
): readonly string[] {
  const seen = new Set<string>();
  const citations: string[] = [];

  for (const passage of evidence) {
    if (seen.has(passage.url)) {
      continue;
    }

    seen.add(passage.url);
    citations.push(citationOf(passage));
  }

  return citations.slice(0, 3);
}
