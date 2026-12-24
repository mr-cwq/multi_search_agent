import assert from "node:assert/strict";

import { describe, expect, it } from "vitest";

import { createMemoryEvidenceStore } from "../src/adapters/memory/evidence-store.js";
import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { createMemoryStepOutputStore } from "../src/adapters/memory/step-output-store.js";
import { runVerifyStep } from "../src/application/verify-step.js";
import type { VerifyStepDeps } from "../src/application/verify-step.js";
import type { ClaimDraft } from "../src/domain/claim.js";
import { GATE_VERSION } from "../src/domain/claim.js";
import { appError } from "../src/domain/errors.js";
import type { AppError } from "../src/domain/errors.js";
import type { Evidence } from "../src/domain/evidence.js";
import { draftReportOf, publishedReportOf } from "../src/domain/report.js";
import type { DraftMetadata, DraftSection } from "../src/domain/report.js";
import { err } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { Run } from "../src/domain/run.js";
import type { RunEventPayload } from "../src/domain/run-event.js";
import { STEP_OUTPUT_SCHEMA_VERSION } from "../src/domain/step-output.js";
import type { StepOutput } from "../src/domain/step-output.js";
import type { EvidenceStore } from "../src/ports/evidence-store.js";
import type { StepOutputStore } from "../src/ports/step-output-store.js";
import { createFakeClock } from "./support/fake-clock.js";

/**
 * The support-gate step: one judgement over the draft synthesize stored, an
 * artifact that is the report rather than the draft, and a log that says what it
 * refused without being told twice.
 *
 * The evidence here is a real memory store with real text, because the gate's
 * whole question is whether a quote still sits at its offset — a stub answering
 * "yes" would test the stub.
 */

const RUN_ID = "run_verify";
const QUESTION = "how does fts5 rank";

const TEXT_A =
  "SQLite's FTS5 module ranks rows with bm25. A column weight changes which match dominates.";
const TEXT_B = "Trigram tokenisers index substrings instead of whole words.";

const FIRST = "SQLite's FTS5 module ranks rows with bm25.";
const SECOND = "A column weight changes which match dominates.";

function hash(text: string): string {
  return `h(${text})`;
}

const METADATA: DraftMetadata = {
  rounds: 1,
  sources: ["https://a.test/fts5", "https://b.test/trigram"],
  degraded: [],
  usage: { inputTokens: 100, outputTokens: 50, microUsd: 45 },
  costUsd: "0.000045",
  pricingVersion: "2026-12-01",
  model: "gpt-4o-mini",
};

interface Harness {
  readonly deps: VerifyStepDeps;
  readonly store: ReturnType<typeof createMemoryRunStore>;
  readonly outputs: ReturnType<typeof createMemoryStepOutputStore>;
  readonly evidence: EvidenceStore;
  /** The synthesize artifact's digest: what the gate's identity is derived from. */
  readonly upstreamHash: string;
  /** `shown`, in block order: what a `cites` number means. */
  readonly shown: readonly string[];
}

/** A run whose synthesize step already stored a draft of `sections`. */
function harness(
  sections: readonly DraftSection[],
  options: {
    readonly overrides?: Partial<VerifyStepDeps>;
    readonly draft?: boolean;
    /** The schema the draft row claims, for the rollback case. */
    readonly schemaVersion?: number;
  } = {},
): Harness {
  const store = createMemoryRunStore();
  const outputs = createMemoryStepOutputStore();
  const evidence = createMemoryEvidenceStore();
  const clock = createFakeClock();

  const run: Run = {
    id: RUN_ID,
    question: QUESTION,
    status: "queued",
    createdAt: 0,
    constraints: { maxRounds: 1, budgetUsd: 1 },
  };
  assert.ok(store.createRun(run).ok);

  const pageA = evidence.storePage({
    url: "https://a.test/fts5",
    text: TEXT_A,
    htmlHash: "html_a",
    bytes: 100,
    fetchedAt: 1,
    evidence: [
      { id: "ev_first", quote: FIRST, offset: 0, publishedAt: null },
      { id: "ev_second", quote: SECOND, offset: TEXT_A.indexOf(SECOND), publishedAt: null },
    ],
  });
  assert.ok(pageA.ok);
  const pageB = evidence.storePage({
    url: "https://b.test/trigram",
    text: TEXT_B,
    htmlHash: "html_b",
    bytes: 80,
    fetchedAt: 1,
    evidence: [{ id: "ev_third", quote: TEXT_B, offset: 0, publishedAt: null }],
  });
  assert.ok(pageB.ok);

  const shown = ["ev_first", "ev_second", "ev_third"];

  // The synthesize step, written the way `runSynthesizeStep` writes it: created,
  // running, artifact, then `step.ended` with the artifact's digest.
  const stored = outputs.put({
    runId: RUN_ID,
    stepId: "synthesize",
    kind: "synthesize",
    inputHash: "h(synthesize)",
    schemaVersion: options.schemaVersion ?? STEP_OUTPUT_SCHEMA_VERSION,
    payload: draftReportOf("How fts5 ranks", sections, shown, METADATA),
    createdAt: clock.now(),
  });
  assert.ok(stored.ok);

  if (options.draft !== false) {
    assert.ok(
      store.appendEvent(RUN_ID, {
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
      store.appendEvent(RUN_ID, {
        eventId: `${RUN_ID}:synthesize:running:1`,
        at: clock.now(),
        payload: { type: "step.status", stepId: "synthesize", status: "running", attempts: 1 },
      }).ok,
    );
    assert.ok(
      store.appendEvent(RUN_ID, {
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
  }

  return {
    store,
    outputs,
    evidence,
    upstreamHash: stored.value.outputHash,
    shown,
    deps: {
      runs: store,
      outputs,
      evidence,
      clock,
      hash,
      ...options.overrides,
    },
  };
}

function claim(text: string, cites: readonly number[]): ClaimDraft {
  return { text, cites };
}

/**
 * What the scheduler asks the gate: which draft, and which pass at the report.
 * Most cases judge the first pass, so they name only the digest.
 */
function asked(
  upstreamHash: string,
  pass = 1,
  round = 1,
): { runId: string; upstreamHash: string; pass: number; round: number } {
  return { runId: RUN_ID, upstreamHash, pass, round };
}

function payloadOf(store: ReturnType<typeof createMemoryRunStore>, stepId: string): RunEventPayload | null {
  const events = store.listEvents(RUN_ID);
  assert.ok(events.ok);

  const found = [...events.value].reverse().find(
    (event) => event.payload.type === "step.ended" && event.payload.stepId === stepId,
  );

  return found?.payload ?? null;
}

describe("the support-gate step", () => {
  it("stores the report it vouched for, and logs the numbers it stored", () => {
    const { deps, outputs, upstreamHash } = harness([
      {
        title: "Ranking",
        claims: [claim("bm25 ranks rows.", [1]), claim("A weight changes the winner.", [2])],
      },
      // Refused: line 9 is not in the block.
      { title: "Trigrams", claims: [claim("Trigrams index substrings.", [9])] },
    ]);

    const result = runVerifyStep(asked(upstreamHash), deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("succeeded");
    expect(result.value.hasReport).toBe(true);

    const stored = outputs.get(RUN_ID, "support-gate");
    assert.ok(stored.ok);
    const report = publishedReportOf(stored.value.payload);
    expect(report).not.toBeNull();
    assert.ok(report !== null);

    expect(report.sections.map((section) => section.claims.map((entry) => entry.id))).toEqual([["c1", "c2"]]);
    expect(report.citations.map((entry) => [entry.n, entry.evidenceId, entry.offset])).toEqual([
      [1, "ev_first", 0],
      [2, "ev_second", TEXT_A.indexOf(SECOND)],
    ]);
    expect(report.unsupported).toEqual([
      { text: "Trigrams index substrings.", reason: "missing_evidence", cites: [9], section: "Trigrams" },
    ]);
    expect(report.stats).toEqual({
      claimsTotal: 2,
      unsupportedTotal: 1,
      // Three citations were offered and two resolved: the refused claim's line 9
      // is still a citation the model made, and still one that did not resolve.
      citationOffered: 3,
      citationResolved: 2,
      citationResolveRatio: 2 / 3,
      byReason: { no_citation: 0, missing_evidence: 1, offset_mismatch: 0, source_gone: 0 },
    });
    // The gate that judged it is part of the report's identity (ADR-0021).
    expect(report.metadata.gateVersion).toBe(GATE_VERSION);
    expect(report.metadata.costUsd).toBe(METADATA.costUsd);

    // The log carries the same numbers the artifact does — one source, two places.
    const ended = payloadOf(deps.runs, "support-gate");
    assert.ok(ended !== null && ended.type === "step.ended");
    expect(ended.stats).toEqual(report.stats);
    expect(ended.outputHash).toBe(stored.value.outputHash);
  });

  it("fails with E_NO_SUPPORTED_CLAIM rather than storing a report with nothing in it", () => {
    const { deps, outputs, upstreamHash } = harness([
      { title: "Nothing", claims: [claim("Bare.", []), claim("Also bare.", [])] },
    ]);

    const result = runVerifyStep(asked(upstreamHash), deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.code).toBe("E_NO_SUPPORTED_CLAIM");
    expect(result.value.hasReport).toBe(false);

    // No artifact: an empty report would be a promise the run cannot keep.
    expect(outputs.get(RUN_ID, "support-gate").ok).toBe(false);

    const ended = payloadOf(deps.runs, "support-gate");
    assert.ok(ended !== null && ended.type === "step.ended");
    expect(ended.code).toBe("E_NO_SUPPORTED_CLAIM");
  });

  it("answers a replayed judgement from what it already stored", () => {
    const { deps, store, outputs, upstreamHash } = harness([
      { title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] },
    ]);

    const first = runVerifyStep(asked(upstreamHash), deps);
    assert.ok(first.ok);

    const before = store.listEvents(RUN_ID);
    assert.ok(before.ok);
    const storedFirst = outputs.get(RUN_ID, "support-gate");
    assert.ok(storedFirst.ok);

    const second = runVerifyStep(asked(upstreamHash), deps);
    assert.ok(second.ok);
    expect(second.value.outcome).toBe("succeeded");
    expect(second.value.stepId).toBe(first.value.stepId);

    const after = store.listEvents(RUN_ID);
    assert.ok(after.ok);
    // A replay is not a second judgement: no new created, running or ended.
    expect(after.value.length).toBe(before.value.length);

    const storedAgain = outputs.get(RUN_ID, "support-gate");
    assert.ok(storedAgain.ok);
    expect(storedAgain.value.outputHash).toBe(storedFirst.value.outputHash);
  });

  it("treats a changed gate version as a different input and leaves the old report alone", () => {
    const { deps, outputs, upstreamHash } = harness([
      { title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] },
    ]);

    const first = runVerifyStep(asked(upstreamHash), { ...deps, gateVersion: 1 });
    assert.ok(first.ok);

    const before = outputs.get(RUN_ID, "support-gate");
    assert.ok(before.ok);

    const second = runVerifyStep(asked(upstreamHash), { ...deps, gateVersion: 2 });
    assert.equal(second.ok, false);
    if (!second.ok) {
      expect(second.error.code).toBe("E_STORE_CONFLICT");
      expect(second.error.details?.["reason"]).toBe("gate_input_changed");
    }

    // The rule changed; the report it produced is a fact and stays as it was.
    const after = outputs.get(RUN_ID, "support-gate");
    assert.ok(after.ok);
    expect(after.value.outputHash).toBe(before.value.outputHash);
    const kept = publishedReportOf(after.value.payload);
    expect(kept?.metadata.gateVersion).toBe(1);
  });

  it("judges a revision under its own step, beside the report it already published", () => {
    const { deps, outputs, upstreamHash } = harness([
      { title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] },
    ]);

    const first = runVerifyStep(asked(upstreamHash), deps);
    assert.ok(first.ok);
    expect(first.value.stepId).toBe("support-gate");

    // A second draft, written after a second round: the gate is asked again, and the
    // judgement is named after the round it covers.
    const second = runVerifyStep(asked("h(revision)", 2, 2), deps);

    assert.ok(second.ok);
    expect(second.value.stepId).toBe("support-gate-r2");
    expect(second.value.hasReport).toBe(true);

    // Both reports are facts in the table: a revision is a new judgement, not a
    // rewrite of the one the run already published.
    const kept = outputs.get(RUN_ID, "support-gate");
    const revised = outputs.get(RUN_ID, "support-gate-r2");
    assert.ok(kept.ok && revised.ok);
    expect(revised.value.outputHash).not.toBe(kept.value.outputHash);
  });

  it("refuses to judge when the draft it was told to judge is not there", () => {
    const { deps, upstreamHash } = harness([], { draft: false });

    const result = runVerifyStep(asked(upstreamHash), deps);

    // A step that cannot do its work ends `failed` rather than throwing: the run's
    // verdict belongs to the log, not to the caller (ADR-0012).
    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.code).toBe("E_STORE_NOT_FOUND");
  });

  it("says the draft was written by a newer schema instead of calling it missing", () => {
    const { deps, upstreamHash } = harness([{ title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] }], {
      schemaVersion: STEP_OUTPUT_SCHEMA_VERSION + 1,
    });

    const result = runVerifyStep(asked(upstreamHash), deps);

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    // The row is there; this build cannot read it. Telling the operator the draft
    // is missing would send them to re-run a report that would refuse the same way,
    // and would hide the real cause: a rollback deploy over a newer database.
    expect(result.value.code).toBe("E_STORE_SCHEMA_TOO_NEW");
  });

  it("keeps the store's own refusal instead of calling the draft missing", () => {
    const { deps, upstreamHash } = harness([{ title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] }]);
    // What the SQLite adapter answers when the row's schema is newer than this build:
    // the read itself fails, so the step never gets as far as sniffing a payload.
    const refusing: StepOutputStore = {
      ...deps.outputs,
      get: (): Result<StepOutput, AppError> => err(appError("E_STORE_SCHEMA_TOO_NEW", "row is schema 3")),
    };

    const result = runVerifyStep(asked(upstreamHash), { ...deps, outputs: refusing });

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    expect(result.value.code).toBe("E_STORE_SCHEMA_TOO_NEW");
  });

  it("reports a store fault as a store fault, not as a claim nobody could support", () => {
    const { deps, upstreamHash, evidence } = harness([
      { title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] },
    ]);
    const broken: EvidenceStore = {
      ...evidence,
      getEvidence: (): Result<Evidence, AppError> => err(appError("E_STORE_BUSY", "the evidence table is locked")),
    };

    const result = runVerifyStep(asked(upstreamHash), { ...deps, evidence: broken });

    assert.ok(result.ok);
    expect(result.value.outcome).toBe("failed");
    // Not `missing_evidence`: the store did not answer, which is not the same
    // claim as the store answering "no such row".
    expect(result.value.code).toBe("E_STORE_BUSY");
  });
});

describe("the published report reader", () => {
  it("refuses a payload that is a draft, not a report", () => {
    const { deps, outputs, upstreamHash } = harness([
      { title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] },
    ]);
    runVerifyStep(asked(upstreamHash), deps);

    const draft = outputs.get(RUN_ID, "synthesize");
    assert.ok(draft.ok);
    // The draft says `shown` and `cites`: reading it as a report would publish
    // block numbers as if they were citation numbers.
    expect(publishedReportOf(draft.value.payload)).toBeNull();
    expect(publishedReportOf({ title: "x" })).toBeNull();
    expect(publishedReportOf(null)).toBeNull();
  });
});
