import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { sha256Hex } from "../src/adapters/ids/hash.js";
import { createMemoryStepOutputStore } from "../src/adapters/memory/step-output-store.js";
import { deepFreeze } from "../src/adapters/shared/deep-freeze.js";
import type { AppError } from "../src/domain/errors.js";
import { ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import { STEP_OUTPUT_SCHEMA_VERSION, acceptOutput } from "../src/domain/step-output.js";
import type { StepOutput, StepOutputDraft } from "../src/domain/step-output.js";
import type { StepOutputStore } from "../src/ports/step-output-store.js";

import {
  STEP_OUTPUT_STORE_CONTRACT_CASES,
  outputDraft,
} from "./support/step-output-store-contract.js";

/**
 * A contract suite that cannot fail proves nothing. Every case is run once more
 * against a store sabotaged in exactly the way that case exists to catch; if the
 * case still passes, its assertion is not load bearing and this file goes red.
 */
type Flaw =
  | "dropped-put"
  | "invented-output"
  | "replay-stamps-now"
  | "last-write-wins"
  | "live-read"
  | "flat-key"
  | "version-coerced"
  | "no-transaction";

const FLAWS: readonly Flaw[] = [
  "dropped-put",
  "invented-output",
  "replay-stamps-now",
  "last-write-wins",
  "live-read",
  "flat-key",
  "version-coerced",
  "no-transaction",
];

/** Which sabotage each case must not survive. Every case needs at least one. */
const SENSITIVITY: Readonly<Record<string, readonly Flaw[]>> = {
  "stores an output and reads back exactly what was written": ["dropped-put"],
  "hands out a frozen output that cannot be edited in place": ["live-read"],
  "refuses to read an output that was never stored": ["invented-output"],
  "refuses a second write under the same key with different content, and keeps the first": [
    "last-write-wins",
  ],
  "treats a second write of the same content as already stored": ["replay-stamps-now"],
  "keys by run as well as by step": ["flat-key"],
  "keeps the schema version it was written with, and refuses to read a newer one as this build's": [
    "version-coerced",
  ],
  "rolls back a transaction whose work fails, and stays usable": ["no-transaction"],
};

function keyOf(runId: string, stepId: string): string {
  return `${runId}\u0000${stepId}`;
}

function invented(draft: StepOutputDraft): StepOutput {
  const accepted = acceptOutput(draft, sha256Hex);
  if (!accepted.ok) {
    throw new Error("fixture draft is not acceptable");
  }

  return deepFreeze({ ...accepted.value, payload: deepFreeze(accepted.value.payload) });
}

function flawedStore(flaw: Flaw): StepOutputStore {
  const base = createMemoryStepOutputStore();
  const store: StepOutputStore = { ...base };

  switch (flaw) {
    case "dropped-put": {
      // Says yes, keeps nothing.
      store.put = (draft) => ok(invented(draft));
      break;
    }
    case "invented-output": {
      // A missing output comes back as a plausible one.
      store.get = (runId, stepId) => {
        const found = base.get(runId, stepId);

        return found.ok ? found : ok(invented(outputDraft({ runId, stepId })));
      };
      break;
    }
    case "replay-stamps-now": {
      // A replay lands again, so the output looks newer than it is.
      store.put = (draft) => {
        const found = base.get(draft.runId, draft.stepId);
        if (!found.ok) {
          return base.put(draft);
        }

        const written = base.put(draft);

        return written.ok ? ok({ ...written.value, createdAt: draft.createdAt }) : written;
      };
      break;
    }
    case "last-write-wins": {
      // Different content under one key replaces what was there: a step that ran
      // twice appears to have produced one thing twice.
      const held = new Map<string, StepOutput>();
      store.put = (draft) => {
        const accepted = acceptOutput(draft, sha256Hex);
        if (!accepted.ok) {
          return accepted;
        }

        held.set(keyOf(draft.runId, draft.stepId), invented(draft));

        return ok(invented(draft));
      };
      store.get = (runId, stepId) => {
        const replaced = held.get(keyOf(runId, stepId));

        return replaced === undefined ? base.get(runId, stepId) : ok(replaced);
      };
      break;
    }
    case "live-read": {
      // Hands out mutable copies, so "read the output" quietly becomes "edit it".
      store.get = (runId, stepId) => {
        const found = base.get(runId, stepId);

        return found.ok ? ok<StepOutput>(structuredClone(found.value)) : found;
      };
      break;
    }
    case "flat-key": {
      // Keys by step alone, so two runs collide.
      store.get = (_runId, stepId) => base.get(outputDraft().runId, stepId);
      break;
    }
    case "version-coerced": {
      // Reads every payload as this build's shape.
      store.get = (runId, stepId) => {
        const found = base.get(runId, stepId);

        return found.ok ? ok({ ...found.value, schemaVersion: STEP_OUTPUT_SCHEMA_VERSION }) : found;
      };
      break;
    }
    case "no-transaction": {
      // Runs the body with no unit around it: failures leave their writes behind.
      store.transaction = <T,>(work: () => Result<T, AppError>): Result<T, AppError> => work();
      break;
    }
  }

  return store;
}

function failuresOf(flaw: Flaw): Set<string> {
  const failing = new Set<string>();

  for (const contractCase of STEP_OUTPUT_STORE_CONTRACT_CASES) {
    try {
      contractCase.run(flawedStore(flaw));
    } catch {
      failing.add(contractCase.name);
    }
  }

  return failing;
}

describe("contract sensitivity", () => {
  it("demands a declared flaw for every case, and no phantom entries", () => {
    const names = new Set(STEP_OUTPUT_STORE_CONTRACT_CASES.map((contractCase) => contractCase.name));

    for (const name of names) {
      assert.ok(SENSITIVITY[name] !== undefined && SENSITIVITY[name].length > 0, `${name} declares no flaw`);
    }
    for (const declared of Object.keys(SENSITIVITY)) {
      assert.ok(names.has(declared), `${declared} is not a case in the suite`);
    }
  });

  it("makes every case fail once its subject is sabotaged", () => {
    const failingByFlaw = new Map<Flaw, Set<string>>();
    for (const flaw of FLAWS) {
      failingByFlaw.set(flaw, failuresOf(flaw));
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

  it("sabotages only what it claims, so the honest store still passes", () => {
    for (const flaw of FLAWS) {
      assert.ok(
        failuresOf(flaw).size < STEP_OUTPUT_STORE_CONTRACT_CASES.length,
        `${flaw} broke every case at once`,
      );
    }

    for (const contractCase of STEP_OUTPUT_STORE_CONTRACT_CASES) {
      contractCase.run(createMemoryStepOutputStore());
    }
  });
});
