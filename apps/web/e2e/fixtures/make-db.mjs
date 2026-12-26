/**
 * The fixture database `pnpm web:e2e` reads, built by the code that builds runs.
 *
 * **Three runs, all real, none dialled.** A `q01` cassette is replayed by the
 * production retrieval stack (the same rewriter, extractor, chunker, robots policy
 * and evidence store a live run uses), and the model is the scripted `LlmPort` —
 * the one `config.llm = "scripted"` selects in production (ADR-0015). The only
 * substitutions are the two ends: the search transport reads the recording instead
 * of a provider, and the fetcher reads it instead of a socket. Nothing reaches the
 * internet, and no page here is a mock of a run — every event was written by the
 * scheduler that writes events.
 *
 * The second run is created and left alone. Its log stops after `run.created`, so
 * the page that opens it has a run that is genuinely still moving: `resume.mjs`
 * appends the rest while the browser watches. The third is left alone too, and exists
 * only so the case about a stream that never opens has a run nobody else resumes.
 *
 * Why not the CLI: `run start` builds a *live* world (a fixture search source replays
 * a cassette, but the page fetcher has no cassette behind it), so a CLI run over these
 * pages fails with `E_NO_EVIDENCE`. This file assembles the same pipeline the CLI
 * assembles, over a world that is offline by construction.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_DEFAULTS,
  createCassetteSearchPort,
  createDeterministicRewriter,
  createPipelineSteps,
  createReadabilityExtractor,
  createRun,
  createScriptedLlmPort,
  createSemaphore,
  createSystemClock,
  latestPublishedReport,
  openCassetteStore,
  openSqliteEvidenceStore,
  openSqliteRunStore,
  openSqliteStepOutputStore,
  replayFetcher,
  replayResolve,
  runPipeline,
  sha256Hex,
} from "../../../../packages/core/dist/index.js";

/** The question the recording was made for. Its queries are the plan's, verbatim. */
export const QUESTION = "how does sqlite fts5 rank a match";

/** The one cassette this suite replays. Recorded, so `retrieve` can only read it. */
export const CASSETTE = "q01-fts5-ranking";

/**
 * The plan the model hands back, and the report it writes.
 *
 * The queries are the recording's own three: a plan may search only what was
 * recorded (ADR-0019), so anything else would be a run that finds nothing.
 *
 * Four claims, each citing one block line — the block's first four lines are four
 * different passages of the two pages that survived selection, so the report page
 * has four badges to walk. A claim survives the gate when every citation it offers
 * resolves (ADR-0002), which is why each claim cites exactly one line.
 */
const PLAN = JSON.stringify({
  queries: ["sqlite fts5 bm25 ranking", "sqlite fts5 rank function", "sqlite fts5 column weights"],
  dimension: "how it works",
  outline: ["How the rank is computed", "What the weights change"],
});

const REPORT = JSON.stringify({
  title: "How FTS5 ranks",
  sections: [
    {
      title: "How the rank is computed",
      claims: [
        { text: "FTS5 ranks with bm25 by default.", cites: [1] },
        { text: "A column weight decides which match dominates.", cites: [2] },
      ],
    },
    {
      title: "What the weights change",
      claims: [
        { text: "Weights are set per column.", cites: [3] },
        { text: "The rank is recomputed on every write.", cites: [4] },
      ],
    },
  ],
});

/** The claim the report page's first badge belongs to, for the keyboard case. */
export const FIRST_CLAIM = "A column weight decides which match dominates.";

/** One prepared answer, in the shape the scripted adapter reads off disk. */
function turn(text) {
  return { text, usage: { inputTokens: 120, outputTokens: 40 } };
}

/** The four turns: run A's plan and report, then the same two for the resumed run. */
function scriptOf() {
  return [turn(PLAN), turn(REPORT), turn(PLAN), turn(REPORT)];
}

export function e2eDir(root) {
  return join(root, "apps", "web", ".e2e");
}

/** The retrieval a run reads: the production stack with a cassette at both ends. */
function retrievalFor({ cassette, evidence, clock }) {
  return {
    rewriter: createDeterministicRewriter(),
    search: createCassetteSearchPort(cassette),
    resolve: replayResolve(),
    fetcher: replayFetcher(cassette),
    extractor: createReadabilityExtractor(),
    store: evidence,
    clock,
    hash: sha256Hex,
  };
}

/**
 * Everything a run needs, over one database file.
 *
 * Returned rather than hidden so `resume.mjs` can drive the second run with exactly
 * the inputs the first one had: a resume that rebuilt the world differently would be
 * a second run wearing the first one's id.
 */
export function rig({ root, db, scriptPath }) {
  const openedRuns = openSqliteRunStore(db);
  if (!openedRuns.ok) {
    throw new Error(`openSqliteRunStore: ${openedRuns.error.code}: ${openedRuns.error.message}`);
  }

  const openedOutputs = openSqliteStepOutputStore(db);
  if (!openedOutputs.ok) {
    openedRuns.value.close();
    throw new Error(`openSqliteStepOutputStore: ${openedOutputs.error.code}: ${openedOutputs.error.message}`);
  }

  const openedEvidence = openSqliteEvidenceStore(db);
  if (!openedEvidence.ok) {
    openedOutputs.value.close();
    openedRuns.value.close();
    throw new Error(`openSqliteEvidenceStore: ${openedEvidence.error.code}: ${openedEvidence.error.message}`);
  }

  const cassetteStore = openCassetteStore(join(root, "eval", "cassettes", CASSETTE));
  const cassette = cassetteStore.load();
  if (!cassette.ok) {
    throw new Error(`cassette: ${cassette.error.code}: ${cassette.error.message}`);
  }

  const clock = createSystemClock();
  const runs = openedRuns.value;
  const outputs = openedOutputs.value;
  const evidence = openedEvidence.value;
  const config = {
    ...CONFIG_DEFAULTS,
    model: "gpt-4o-mini",
    llm: "scripted",
    llmScript: scriptPath,
    // One round: the cassette's four pages are the whole world, so a second round
    // would re-read the same passages and only make the fixture slower.
    maxRounds: 1,
    budgetUsd: 0.3,
  };

  const retrieval = retrievalFor({ cassette: cassette.value, evidence, clock });
  const steps = createPipelineSteps({
    runs,
    outputs,
    retrieval,
    llm: createScriptedLlmPort({ path: scriptPath }),
    clock,
    config,
  });
  if (!steps.ok) {
    throw new Error(`createPipelineSteps: ${steps.error.code}: ${steps.error.message}`);
  }

  const slots = createSemaphore(1);
  if (!slots.ok) {
    throw new Error(`createSemaphore: ${slots.error.code}: ${slots.error.message}`);
  }

  return {
    runs,
    outputs,
    evidence,
    clock,
    deps: { runs, clock, steps: steps.value, llmSlots: slots.value },
    close: () => {
      outputs.close();
      evidence.close();
      runs.close();
    },
  };
}

/**
 * Creates one run in the fixture database and returns its id.
 *
 * The id carries a counter as well as a clock: three runs are created in the same
 * millisecond here, and a millisecond-only id is a real id collision the store
 * refuses (`E_STORE_CONFLICT`) — a fixture that fails on its own speed would fail
 * once in twenty runs, which is worse than failing always.
 */
let created = 0;
export function createOne(rigged, question) {
  created += 1;
  const id = `run_e2e${String(created)}_${String(Date.now())}`;

  const made = createRun(
    { store: rigged.runs, now: () => Date.now(), newRunId: () => id },
    { question, budgetUsd: 0.3, maxRounds: 1 },
  );
  if (!made.ok) {
    throw new Error(`createRun: ${made.error.code}: ${made.error.message}`);
  }

  return made.value.run.id;
}

/**
 * Builds the database from nothing.
 *
 * Called by `serve.mjs` before it starts the API, so the read surface and the
 * browser always see the same fixture — a stale `.e2e` from an earlier run would
 * be a report page whose run ids no longer exist.
 */
export async function buildFixture(root) {
  const dir = e2eDir(root);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const db = join(dir, "msa.sqlite");
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, `${JSON.stringify(scriptOf(), null, 2)}\n`, "utf8");

  const rigged = rig({ root, db, scriptPath });

  try {
    const reportRun = createOne(rigged, QUESTION);
    const ran = await runPipeline(reportRun, rigged.deps);
    if (!ran.ok) {
      throw new Error(`runPipeline: ${ran.error.code}: ${ran.error.message}`);
    }

    if (!ran.value.hasReport) {
      throw new Error(`run ${reportRun} ended ${ran.value.status} with no report: the fixture has nothing for the report page`);
    }

    const published = latestPublishedReport(rigged.runs, rigged.outputs, reportRun);
    if (!published.ok) {
      throw new Error(`published report: ${published.error.code}: ${published.error.message}`);
    }

    if (published.value.citations.length < 4) {
      throw new Error(
        `run ${reportRun} published ${String(published.value.citations.length)} citations, wanted 4`,
      );
    }

    // Created, not started: its log stops at `run.created`, which is what makes the
    // timeline case a case about growth rather than about a snapshot replay.
    const runningRun = createOne(rigged, QUESTION);

    // A second untouched run, for the case about a stream that never opens: it must not
    // be the same run another case resumes, or the two would take turns depending on
    // which one ran first.
    const blockedRun = createOne(rigged, QUESTION);

    const state = {
      db,
      question: QUESTION,
      reportRun,
      runningRun,
      blockedRun,
      firstClaim: FIRST_CLAIM,
      citations: published.value.citations.length,
    };

    writeFileSync(join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");

    return state;
  } finally {
    rigged.close();
  }
}

/** The repo root, from wherever this file is imported. */
export function repoRoot() {
  return fileURLToPath(new URL("../../../../", import.meta.url));
}
