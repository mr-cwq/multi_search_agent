import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createMemoryRunStore } from "../src/adapters/memory/run-store.js";
import { ok } from "../src/domain/result.js";
import type { AppError } from "../src/domain/errors.js";
import type { Result } from "../src/domain/result.js";
import type { RunEvent } from "../src/domain/run-event.js";
import type { RunStore } from "../src/ports/run-store.js";

import {
  RUN_STORE_CONTRACT_CASES,
  runFixture,
} from "./support/run-store-contract.js";

/**
 * A contract suite that cannot fail proves nothing. Every case in the suite is
 * therefore run once more against a store sabotaged in exactly the way that
 * case exists to catch; if the case still passes, the assertion is not load
 * bearing and this file goes red.
 */
type Flaw =
  | "dropped-create"
  | "dropped-append"
  | "invented-run"
  | "live-log"
  | "double-append"
  | "accept-anything"
  | "stale-status"
  | "sloppy-create"
  | "frozen-seq"
  | "no-transaction"
  | "with-delete"
  | "stale-steps"
  | "dropped-usage"
  | "stale-metrics"
  | "sloppy-list";

const FLAWS: readonly Flaw[] = [
  "dropped-create",
  "dropped-append",
  "invented-run",
  "live-log",
  "double-append",
  "accept-anything",
  "stale-status",
  "sloppy-create",
  "frozen-seq",
  "no-transaction",
  "with-delete",
  "stale-steps",
  "dropped-usage",
  "stale-metrics",
  "sloppy-list",
];

/** Which sabotage each case must not survive. Every case needs at least one. */
const SENSITIVITY: Readonly<Record<string, readonly Flaw[]>> = {
  "creates a run as a queued run whose first event is its creation": ["dropped-create"],
  "reads back exactly the run it stored, and nothing from another run": ["dropped-create"],
  "reports an unknown run instead of inventing one": ["invented-run"],
  "refuses a second run with the same id": ["sloppy-create"],
  "refuses a run that is not created queued": ["sloppy-create"],
  "numbers appends from the creation event onwards": ["frozen-seq"],
  "folds status events into the run it hands back": ["stale-status"],
  "refuses to resurrect a finished run": ["accept-anything"],
  "returns the original event when an idempotency key is replayed": ["double-append"],
  "refuses a replayed key that carries a different payload": ["accept-anything"],
  "hands out a frozen log that cannot be rewritten in place": ["live-log"],
  "exposes no way to delete or rewrite an event": ["with-delete"],
  "records the step lifecycle in the same log, and folds it": ["dropped-create"],
  "refuses a step that belongs to another run": ["accept-anything"],
  "refuses an illegal step transition": ["accept-anything"],
  "commits every write of a successful transaction": ["dropped-create"],
  "rolls back the whole transaction when the work reports an error": ["no-transaction"],
  "rolls back when the work throws, and stays usable": ["no-transaction"],
  "keeps every concurrent append, numbered once": ["dropped-append"],
  "ends an attempt with its cost, and folds the end into the step": ["stale-steps", "dropped-usage"],
  "keeps a failed end's reason, and refuses to end the same attempt twice": ["accept-anything"],
  "refuses an end that does not say why it failed, whatever the adapter": ["accept-anything"],
  "treats a replayed end as the same fact, whether or not it spells undefined": ["double-append"],
  "gives a failed attempt another try, and the step waits for it": ["dropped-append"],
  "refuses a retry that skips the attempt that failed, whatever the adapter": ["accept-anything"],
  "keeps a degradation in the log without ending the run": ["stale-status"],
  "keeps a heartbeat as a fact about a run that stays where it was": ["stale-status"],
  "refuses a heartbeat whose clocks disagree, whatever the adapter": ["accept-anything"],
  "records one ledger per run, and folds the marker that says it exists": ["stale-metrics"],
  "lists the newest runs first, at most as many as were asked for": ["sloppy-list"],
  "lists nothing when there are no runs, rather than failing": ["invented-run"],
};

function fakeEvent(runId: string, eventId: string, payload: RunEvent["payload"], at = 0): RunEvent {
  return { runId, seq: 1, eventId, at, payload };
}

function flawedStore(flaw: Flaw): RunStore {
  const base = createMemoryRunStore();
  const store: RunStore = { ...base };

  switch (flaw) {
    case "dropped-create": {
      // Says yes, keeps nothing.
      store.createRun = (run) => ok({ run, steps: [], metricsReported: false, lastSeq: 1 });
      break;
    }
    case "dropped-append": {
      // Loses every third write: the log looks plausible and is incomplete.
      let seen = 0;
      store.appendEvent = (runId, draft) => {
        seen += 1;

        return seen % 3 === 0
          ? ok(fakeEvent(runId, draft.eventId, draft.payload, draft.at))
          : base.appendEvent(runId, draft);
      };
      break;
    }
    case "sloppy-create": {
      // Accepts a duplicate id and a run that is not queued.
      store.createRun = (run) => {
        const first = base.createRun(run);
        return first.ok ? first : ok({ run, steps: [], metricsReported: false, lastSeq: 1 });
      };
      break;
    }
    case "invented-run": {
      store.getRun = (runId) => {
        const found = base.getRun(runId);
        return found.ok ? found : ok({ run: runFixture({ id: runId }), steps: [], metricsReported: false, lastSeq: 1 });
      };
      // The list invents too: a reader must not be handed a run that was never written.
      store.listRuns = () => ok([{ run: runFixture({ id: "run_invented" }), steps: [], metricsReported: false, lastSeq: 1 }]);
      break;
    }
    case "stale-status": {
      // Reports the creation state forever: the log is written, never folded.
      store.getRun = (runId) => {
        const found = base.getRun(runId);
        if (!found.ok) {
          return found;
        }

        const events = base.listEvents(runId);
        const created = events.ok ? events.value[0] : undefined;
        const run = created?.payload.type === "run.created" ? created.payload.run : found.value.run;

        return ok({
          run,
          steps: found.value.steps,
          metricsReported: found.value.metricsReported,
          lastSeq: found.value.lastSeq,
        });
      };
      break;
    }
    case "live-log": {
      // Hands out mutable copies, so "read the log" quietly becomes "edit it".
      store.listEvents = (runId) => {
        const found = base.listEvents(runId);
        return found.ok ? ok(found.value.map((event) => structuredClone(event))) : found;
      };
      break;
    }
    case "double-append": {
      // Ignores the idempotency key: a replay appends again.
      store.appendEvent = (runId, draft) => {
        const first = base.appendEvent(runId, draft);
        if (!first.ok) {
          return first;
        }

        return base.appendEvent(runId, { ...draft, eventId: `${draft.eventId}#again` });
      };
      break;
    }
    case "accept-anything": {
      // Says yes to writes the store refused, without storing them.
      store.appendEvent = (runId, draft) => {
        const result = base.appendEvent(runId, draft);
        return result.ok ? result : ok(fakeEvent(runId, draft.eventId, draft.payload, draft.at));
      };
      break;
    }
    case "frozen-seq": {
      store.appendEvent = (runId, draft) => {
        const result = base.appendEvent(runId, draft);
        return result.ok ? ok({ ...result.value, seq: 1 }) : result;
      };
      break;
    }
    case "no-transaction": {
      // Runs the body with no unit around it: failures leave their writes behind.
      store.transaction = <T,>(work: () => Result<T, AppError>): Result<T, AppError> => work();
      break;
    }
    case "with-delete": {
      return Object.assign(store, { deleteEvent: () => ok(undefined) });
    }
    case "stale-steps": {
      // Folds the run but never the steps: the log says succeeded, the projection still says pending.
      store.getRun = (runId) => {
        const found = base.getRun(runId);
        if (!found.ok) {
          return found;
        }

        return ok({
          run: found.value.run,
          steps: found.value.steps.map((step) => ({ ...step, status: "pending" as const })),
          metricsReported: found.value.metricsReported,
          lastSeq: found.value.lastSeq,
        });
      };
      break;
    }
    case "stale-metrics": {
      // Keeps the ledger in the log and never folds the marker: a reader is told
      // the run has no numbers even though the numbers are right there.
      store.getRun = (runId) => {
        const found = base.getRun(runId);
        if (!found.ok) {
          return found;
        }

        return ok({ ...found.value, metricsReported: false });
      };
      break;
    }
    case "sloppy-list": {
      // Ignores the order it promised: the list a caller gets is not the list it asked for.
      store.listRuns = (limit) => {
        const listed = base.listRuns(limit);

        return listed.ok ? ok([...listed.value].reverse()) : listed;
      };
      break;
    }
    case "dropped-usage": {
      // Keeps the event and forgets what it cost: the log looks complete and the spend is invisible.
      store.listEvents = (runId) => {
        const found = base.listEvents(runId);
        if (!found.ok) {
          return found;
        }

        return ok(
          found.value.map((event) =>
            event.payload.type === "step.ended"
              ? { ...event, payload: { ...event.payload, usage: undefined } }
              : event,
          ),
        );
      };
      break;
    }
  }

  return store;
}

async function failuresOf(flaw: Flaw): Promise<Set<string>> {
  const failing = new Set<string>();

  for (const contractCase of RUN_STORE_CONTRACT_CASES) {
    try {
      await contractCase.run(flawedStore(flaw));
    } catch {
      failing.add(contractCase.name);
    }
  }

  return failing;
}

describe("contract sensitivity", () => {
  it("demands a declared flaw for every case, and no phantom entries", () => {
    const names = new Set(RUN_STORE_CONTRACT_CASES.map((contractCase) => contractCase.name));

    assert.ok(names.size >= 12, `the suite covers ${names.size} cases, the ticket asks for 12`);
    for (const name of names) {
      assert.ok(SENSITIVITY[name] !== undefined && SENSITIVITY[name].length > 0, `${name} declares no flaw`);
    }
    for (const declared of Object.keys(SENSITIVITY)) {
      assert.ok(names.has(declared), `${declared} is not a case in the suite`);
    }
  });

  it("makes every case fail once its subject is sabotaged", async () => {
    const failingByFlaw = new Map<Flaw, Set<string>>();
    for (const flaw of FLAWS) {
      failingByFlaw.set(flaw, await failuresOf(flaw));
    }

    for (const [name, flaws] of Object.entries(SENSITIVITY)) {
      for (const flaw of flaws) {
        assert.ok(
          failingByFlaw.get(flaw)?.has(name) === true,
          `"${name}" still passes with flaw ${flaw} — the assertion is not load bearing`,
        );
      }
    }
  });

  it("sabotages only what it claims, so the honest store still passes", async () => {
    for (const flaw of FLAWS) {
      const failing = await failuresOf(flaw);
      assert.ok(failing.size < RUN_STORE_CONTRACT_CASES.length, `${flaw} broke every case at once`);
    }

    for (const contractCase of RUN_STORE_CONTRACT_CASES) {
      await contractCase.run(createMemoryRunStore());
    }
  });
});




