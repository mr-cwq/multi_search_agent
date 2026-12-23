import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { sha256Hex } from "../../src/adapters/ids/hash.js";
import { appError } from "../../src/domain/errors.js";
import type { AppError, AppErrorCode } from "../../src/domain/errors.js";
import { err } from "../../src/domain/result.js";
import type { Result } from "../../src/domain/result.js";
import {
  STEP_OUTPUT_SCHEMA_VERSION,
  acceptOutput,
  currentPayload,
} from "../../src/domain/step-output.js";
import type { StepOutputDraft } from "../../src/domain/step-output.js";
import type { StepOutputStore } from "../../src/ports/step-output-store.js";

/**
 * The StepOutputStore contract, as data rather than as one adapter's test file:
 * the memory adapter runs it today and the SQLite adapter must run the same
 * cases, so the contract is the asset and the adapters are the replaceable part.
 *
 * The companion `step-output-store.sensitivity.test.ts` breaks each rule in turn
 * to prove these cases can fail, and the SQLite adapter adds the cases only a
 * durable store can have (a row edited behind its back).
 */

const AT = 1766400000000;

export function outputDraft(overrides: Partial<StepOutputDraft> = {}): StepOutputDraft {
  return {
    runId: "run_01",
    stepId: "step_plan",
    kind: "plan",
    inputHash: "sha256:5e0d",
    schemaVersion: STEP_OUTPUT_SCHEMA_VERSION,
    payload: {
      queries: [{ q: "node 22 sqlite", dimension: "release" }],
      outline: [{ heading: "What shipped", intent: "name the API" }],
    },
    createdAt: AT,
    ...overrides,
  };
}

/** The digest an accepted draft must be stored with, computed the domain's way. */
export function digestOf(draft: StepOutputDraft): string {
  const accepted = acceptOutput(draft, sha256Hex);

  if (!accepted.ok) {
    throw new Error(`fixture draft is not acceptable: ${accepted.error.code}`);
  }

  return accepted.value.outputHash;
}

export function expectOk<T>(result: Result<T, AppError>, what: string): T {
  if (!result.ok) {
    assert.fail(`${what}: expected ok, got ${result.error.code} (${result.error.message})`);
  }

  return result.value;
}

export function expectErr<T>(result: Result<T, AppError>, code: AppErrorCode, what: string): AppError {
  if (result.ok) {
    assert.fail(`${what}: expected ${code}, got ok`);
  }

  assert.equal(result.error.code, code, `${what}: wrong code (${result.error.message})`);

  return result.error;
}

export interface StepOutputStoreCase {
  readonly name: string;
  readonly run: (store: StepOutputStore) => void;
}

export const STEP_OUTPUT_STORE_CONTRACT_CASES: readonly StepOutputStoreCase[] = [
  {
    name: "stores an output and reads back exactly what was written",
    run(store) {
      const draft = outputDraft();
      const stored = expectOk(store.put(draft), "put");
      const read = expectOk(store.get(draft.runId, draft.stepId), "get");

      assert.deepEqual(read, stored, "what came back is what was stored");
      assert.deepEqual(read.payload, draft.payload, "the payload is not reshaped");
      assert.equal(read.inputHash, "sha256:5e0d");
      assert.equal(read.schemaVersion, STEP_OUTPUT_SCHEMA_VERSION);
      assert.equal(read.createdAt, AT);
      assert.equal(read.outputHash, digestOf(draft), "the stored digest is the content's digest");
    },
  },
  {
    name: "hands out a frozen output that cannot be edited in place",
    run(store) {
      const draft = outputDraft();
      expectOk(store.put(draft), "put");
      const read = expectOk(store.get(draft.runId, draft.stepId), "get");

      assert.ok(Object.isFrozen(read), "the output is frozen");
      assert.ok(Object.isFrozen(read.payload), "the payload is frozen");
      assert.ok(
        Object.isFrozen((read.payload as { queries: unknown[] }).queries),
        "nested values are frozen too, so a caller cannot edit the store through them",
      );
      assert.throws(() => {
        (read as unknown as { outputHash: string }).outputHash = "sha256:tampered";
      }, TypeError);

      assert.equal(
        expectOk(store.get(draft.runId, draft.stepId), "get again").outputHash,
        digestOf(draft),
        "the store still holds the original digest",
      );
    },
  },
  {
    name: "refuses to read an output that was never stored",
    run(store) {
      const missing = expectErr(store.get("run_01", "step_absent"), "E_STORE_NOT_FOUND", "get");

      assert.match(missing.message, /step_absent/);
      assert.equal(missing.details?.["stepId"], "step_absent");
    },
  },
  {
    name: "refuses a second write under the same key with different content, and keeps the first",
    run(store) {
      const first = outputDraft();
      expectOk(store.put(first), "first put");

      const second = outputDraft({ payload: { queries: [], outline: [] } });
      const conflict = expectErr(store.put(second), "E_STORE_CONFLICT", "second put");

      assert.match(conflict.message, /step_plan/);
      assert.equal(conflict.details?.["held"], digestOf(first), "the conflict names what is stored");
      assert.equal(conflict.details?.["offered"], digestOf(second));

      const read = expectOk(store.get(first.runId, first.stepId), "get");
      assert.deepEqual(read.payload, first.payload, "the first write is still the one stored");
      assert.equal(read.outputHash, digestOf(first));
    },
  },
  {
    name: "treats a second write of the same content as already stored",
    run(store) {
      const draft = outputDraft();
      const first = expectOk(store.put(draft), "first put");
      const again = expectOk(store.put(outputDraft({ createdAt: AT + 5000 })), "second put");

      assert.equal(again.outputHash, first.outputHash);
      assert.equal(again.createdAt, AT, "the first write's time stands, not the replay's");
    },
  },
  {
    name: "keys by run as well as by step",
    run(store) {
      const one = outputDraft();
      const other = outputDraft({ runId: "run_02" });
      expectOk(store.put(one), "run_01");
      expectOk(store.put(other), "run_02");

      assert.deepEqual(expectOk(store.get("run_01", "step_plan"), "run_01 read").payload, one.payload);
      assert.equal(expectOk(store.get("run_02", "step_plan"), "run_02 read").runId, "run_02");
    },
  },
  {
    name: "keeps the schema version it was written with, and refuses to read a newer one as this build's",
    run(store) {
      const newer = outputDraft({ schemaVersion: STEP_OUTPUT_SCHEMA_VERSION + 1, payload: { sections: [] } });
      expectOk(store.put(newer), "put a newer version");

      const read = expectOk(store.get(newer.runId, newer.stepId), "get");
      assert.equal(read.schemaVersion, STEP_OUTPUT_SCHEMA_VERSION + 1, "the version is not rewritten");
      assert.deepEqual(read.payload, { sections: [] }, "the payload is not migrated or reshaped");

      const refused = expectErr(currentPayload(read), "E_STORE_SCHEMA_TOO_NEW", "read as current");
      assert.equal(refused.details?.["schemaVersion"], String(STEP_OUTPUT_SCHEMA_VERSION + 1));
    },
  },
  {
    name: "rolls back a transaction whose work fails, and stays usable",
    run(store) {
      const draft = outputDraft();
      const rolled = store.transaction(() => {
        const written = store.put(draft);
        assert.ok(written.ok, "the write itself succeeds");

        return err(appError("E_INTERNAL", "the work after the write failed"));
      });
      expectErr(rolled, "E_INTERNAL", "the transaction");

      expectErr(store.get(draft.runId, draft.stepId), "E_STORE_NOT_FOUND", "get after rollback");
      expectOk(store.put(draft), "put after rollback");
    },
  },
];

export function describeStepOutputStoreContract(label: string, factory: () => StepOutputStore): void {
  describe(`StepOutputStore contract (${label})`, () => {
    for (const contractCase of STEP_OUTPUT_STORE_CONTRACT_CASES) {
      it(contractCase.name, () => {
        contractCase.run(factory());
      });
    }
  });
}
