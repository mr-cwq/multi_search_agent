import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import SqliteDatabase from "better-sqlite3";

import { openSqliteStepOutputStore } from "../src/index.js";
import type { SqliteStepOutputStore } from "../src/index.js";

import {
  describeStepOutputStoreContract,
  digestOf,
  expectErr,
  expectOk,
  outputDraft,
} from "./support/step-output-store-contract.js";

const open: SqliteStepOutputStore[] = [];
const dirs: string[] = [];

function freshDatabase(): { path: string; store: SqliteStepOutputStore } {
  const dir = mkdtempSync(join(tmpdir(), "msa-outputs-"));
  dirs.push(dir);
  const path = join(dir, "msa.sqlite");
  const store = expectOk(openSqliteStepOutputStore(path), "open store");
  open.push(store);

  return { path, store };
}

afterEach(() => {
  for (const store of open.splice(0)) {
    store.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describeStepOutputStoreContract("sqlite", () => {
  const { store } = freshDatabase();

  return store;
});

describe("what only a durable store can be asked", () => {
  it("runs in WAL mode with a busy timeout, like the other stores on this file", () => {
    const { store } = freshDatabase();

    expect(store.journalMode()).toBe("wal");
    expect(store.busyTimeout()).toBeGreaterThan(0);
  });

  it("survives a restart, digest and payload included", () => {
    const first = freshDatabase();
    const draft = outputDraft({ payload: { queries: [], outline: [{ heading: "中文标题", intent: "跨重启" }] } });
    expectOk(first.store.put(draft), "put");
    first.store.close();
    open.splice(
      open.findIndex((store) => store === first.store),
      1,
    );

    const reopened = expectOk(openSqliteStepOutputStore(first.path), "reopen");
    open.push(reopened);

    const read = expectOk(reopened.get(draft.runId, draft.stepId), "get after restart");
    expect(read.payload).toEqual(draft.payload);
    expect(read.outputHash).toBe(digestOf(draft));
    expect(read.createdAt).toBe(draft.createdAt);
  });

  it("refuses a row whose payload was edited behind the store's back", () => {
    const { path, store } = freshDatabase();
    const draft = outputDraft();
    expectOk(store.put(draft), "put");

    // The digest in the row no longer describes the payload in the row: the two
    // sides of the joint disagree, which is damage and not a new output.
    const db = new SqliteDatabase(path);
    db.prepare("UPDATE step_outputs SET payload_json = ? WHERE step_id = ?").run(
      '{"queries":[],"outline":[]}',
      draft.stepId,
    );
    db.close();

    const read = expectErr(store.get(draft.runId, draft.stepId), "E_STORE_CONFLICT", "get");
    expect(read.details?.["held"]).toBe(digestOf(draft));
    expect(read.details?.["computed"]).not.toBe(digestOf(draft));
  });

  it("refuses a row whose step kind this build does not know", () => {
    const { path, store } = freshDatabase();
    const draft = outputDraft();
    expectOk(store.put(draft), "put");

    const db = new SqliteDatabase(path);
    db.prepare("UPDATE step_outputs SET kind = 'grade' WHERE step_id = ?").run(draft.stepId);
    db.close();

    const read = expectErr(store.get(draft.runId, draft.stepId), "E_STORE_SCHEMA_TOO_NEW", "get");
    expect(read.details?.["kind"]).toBe("grade");
  });

  it("refuses a row whose payload is not JSON at all", () => {
    const { path, store } = freshDatabase();
    const draft = outputDraft();
    expectOk(store.put(draft), "put");

    const db = new SqliteDatabase(path);
    db.prepare("UPDATE step_outputs SET payload_json = ? WHERE step_id = ?").run("{oops", draft.stepId);
    db.close();

    expectErr(store.get(draft.runId, draft.stepId), "E_STORE_CONFLICT", "get");
  });
});
