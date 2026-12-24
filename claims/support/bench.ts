import assert from "node:assert/strict";

import {
  REPORT_STEP_KIND,
  STEP_OUTPUT_SCHEMA_VERSION,
  createMemoryEvidenceStore,
  createMemoryRunStore,
  createMemoryStepOutputStore,
  draftReportOf,
  passStepIdOf,
  publishedReportOf,
  runVerifyStep,
} from "@msa/core";
import type {
  ClaimDraft,
  DraftMetadata,
  DraftSection,
  EvidenceStore,
  Report,
  Run,
  StepOutcome,
  UnsupportedClaim,
  UnsupportedReason,
} from "@msa/core";

import { createFakeClock } from "../../packages/core/test/support/fake-clock.js";

import { damage } from "./damage.js";
import type { Damage } from "./damage.js";

/**
 * One draft, judged once, on a store that really holds the passages it cites.
 *
 * The claims suite asks one question — *which reason does the gate give?* — so the
 * bench keeps everything else fixed: one run, one page of real text, one second page,
 * four block lines, and a draft the case writes. The evidence is a real store, not a
 * lookup that answers "fine": the gate's whole job is comparing a quote to the text
 * at an offset, and a stub that agrees would test the stub.
 *
 * `damage` is applied to a *store*, never to the gate: a case says which data is
 * wrong (an offset that moved, a page whose text is gone) and the wiring that resolves
 * citations stays the production one (ADR-0020).
 */

const RUN_ID = "run_claims";

const TEXT_A =
  "SQLite's FTS5 module ranks rows with bm25. The module keeps an inverted index of tokens.";
const TEXT_B = "Trigram tokenisers index substrings instead of whole words.";
/** The one passage on its own page: a page that goes missing must cost exactly one claim. */
const TEXT_C = "A column weight changes which match dominates.";

const RANK = "SQLite's FTS5 module ranks rows with bm25.";
const INDEX = "The module keeps an inverted index of tokens.";

/** What the model was shown, in block order: `1` is `SHOWN[0]`. */
const SHOWN = ["ev_rank", "ev_weight", "ev_index", "ev_trigram"] as const;

const METADATA: DraftMetadata = {
  rounds: 1,
  sources: ["https://a.test/fts5", "https://b.test/trigram", "https://c.test/weighting"],
  degraded: [],
  usage: { inputTokens: 100, outputTokens: 50, microUsd: 45 },
  costUsd: "0.000045",
  pricingVersion: "2026-12-01",
  model: "gpt-4o-mini",
};

/** Writes the bench's three pages into any evidence store — memory today, SQLite in the tamper case. */
export function seedInto(store: EvidenceStore): void {
  const pages = [
    {
      url: "https://a.test/fts5",
      text: TEXT_A,
      htmlHash: "html_a",
      bytes: 120,
      fetchedAt: 1,
      evidence: [
        { id: "ev_rank", quote: RANK, offset: TEXT_A.indexOf(RANK), publishedAt: null },
        { id: "ev_index", quote: INDEX, offset: TEXT_A.indexOf(INDEX), publishedAt: null },
      ],
    },
    {
      url: "https://b.test/trigram",
      text: TEXT_B,
      htmlHash: "html_b",
      bytes: 64,
      fetchedAt: 1,
      evidence: [{ id: "ev_trigram", quote: TEXT_B, offset: 0, publishedAt: null }],
    },
    {
      url: "https://c.test/weighting",
      text: TEXT_C,
      htmlHash: "html_c",
      bytes: 48,
      fetchedAt: 1,
      evidence: [{ id: "ev_weight", quote: TEXT_C, offset: 0, publishedAt: null }],
    },
  ];

  for (const page of pages) {
    const stored = store.storePage(page);
    if (!stored.ok) {
      throw new Error(`seedInto: ${stored.error.code}: ${stored.error.message}`);
    }
  }
}

/** A memory store with the bench's pages in it. */
function seededEvidence(): EvidenceStore {
  const store = createMemoryEvidenceStore();
  seedInto(store);

  return store;
}

export function claim(text: string, cites: readonly number[]): ClaimDraft {
  return { text, cites };
}

/** What one judgement said, in the terms the suite asks about it. */
export interface Judgement {
  readonly outcome: StepOutcome;
  /** The published report, when the gate published one. */
  readonly report: Report | null;
  readonly kept: number;
  readonly unsupported: readonly UnsupportedClaim[];
  readonly byReason: Readonly<Record<UnsupportedReason, number>>;
}

const NO_REASON: Readonly<Record<UnsupportedReason, number>> = {
  no_citation: 0,
  missing_evidence: 0,
  offset_mismatch: 0,
  source_gone: 0,
};

export interface JudgeOptions {
  /** A store the case prepared itself, e.g. a SQLite file someone tampered with. */
  readonly evidence?: EvidenceStore;
  /** Which of the store's data is wrong. The gate's code path is untouched. */
  readonly damage?: Damage;
}

/** Judges one draft against the bench's evidence and reads the report back out. */
export function judge(sections: readonly DraftSection[], options: JudgeOptions = {}): Judgement {
  const runs = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();
  const clock = createFakeClock();

  const base = options.evidence ?? seededEvidence();
  const evidence = options.damage === undefined ? base : damage(base, options.damage);

  const run: Run = {
    id: RUN_ID,
    question: "how does fts5 rank",
    status: "queued",
    createdAt: 0,
    constraints: { maxRounds: 1, budgetUsd: 1 },
  };
  assert.ok(runs.createRun(run).ok);

  const stored = outputs.put({
    runId: RUN_ID,
    stepId: "synthesize",
    kind: "synthesize",
    inputHash: "h(synthesize)",
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: draftReportOf("How fts5 ranks", sections, SHOWN, METADATA),
    createdAt: clock.now(),
  });
  assert.ok(stored.ok);

  // The synthesize step's own log, written the way the step writes it: the gate reads
  // the draft out of the side table and will not judge one no finished step wrote.
  assert.ok(
    runs.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:synthesize:created`,
      at: clock.now(),
      payload: {
        type: "step.created",
        step: {
          id: "synthesize",
          runId: RUN_ID,
          kind: "synthesize",
          inputHash: "h(synthesize)",
          status: "pending",
          attempts: 1,
          createdAt: clock.now(),
        },
      },
    }).ok,
  );
  assert.ok(
    runs.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:synthesize:running:1`,
      at: clock.now(),
      payload: { type: "step.status", stepId: "synthesize", status: "running", attempts: 1 },
    }).ok,
  );
  assert.ok(
    runs.appendEvent(RUN_ID, {
      eventId: `${RUN_ID}:synthesize:ended:1`,
      at: clock.now(),
      payload: {
        type: "step.ended",
        stepId: "synthesize",
        outcome: "succeeded",
        attempts: 1,
        outputHash: stored.value.outputHash,
      },
    }).ok,
  );

  const ran = runVerifyStep(
    { runId: RUN_ID, upstreamHash: stored.value.outputHash, pass: 1, round: 1 },
    {
      runs,
      outputs,
      evidence,
      clock,
      hash: (text: string) => `h(${text})`,
    },
  );
  assert.ok(ran.ok);

  const stepId = passStepIdOf(REPORT_STEP_KIND, 1, 1);
  assert.ok(stepId.ok);
  const artifact = outputs.get(RUN_ID, stepId.value);
  const report = artifact.ok ? publishedReportOf(artifact.value.payload) : null;

  return {
    outcome: ran.value.outcome,
    report,
    kept: ran.value.stats?.claimsTotal ?? 0,
    unsupported: report?.unsupported ?? [],
    byReason: ran.value.stats?.byReason ?? NO_REASON,
  };
}
