import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import SqliteDatabase from "better-sqlite3";

import { openSqliteRunStore } from "../src/index.js";
import type { SqliteRunStore } from "../src/index.js";

import {
  expectOk,
  runFixture,
  statusDraft,
  stepCreatedDraft,
  stepFixture,
} from "./support/run-store-contract.js";
import { describeRunStoreContract } from "./support/run-store-contract.js";

const open: SqliteRunStore[] = [];
const dirs: string[] = [];

function freshDatabase(): { path: string; store: SqliteRunStore } {
  const dir = mkdtempSync(join(tmpdir(), "msa-sqlite-"));
  dirs.push(dir);
  const path = join(dir, "msa.sqlite");
  const store = expectOk(openSqliteRunStore(path), "open store");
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

describeRunStoreContract("sqlite", () => {
  const { store } = freshDatabase();

  return store;
});

describe("sqlite pragmas", () => {
  it("runs in WAL mode with a busy timeout", () => {
    const { store } = freshDatabase();

    expect(store.journalMode()).toBe("wal");
    expect(store.busyTimeout()).toBeGreaterThan(0);
  });

  it("leaves no WAL sidecar files behind once the store is closed", () => {
    const { path } = freshDatabase();
    for (const store of open.splice(0)) {
      store.close();
    }

    const dir = join(path, "..");
    const remaining = readdirSync(dir).filter((name) => name.startsWith("msa.sqlite") && name !== "msa.sqlite");

    expect(remaining).toEqual([]);
  });
});

describe("write backpressure", () => {
  it("reports E_STORE_BUSY instead of E_INTERNAL when the lock is held past the timeout", () => {
    const dir = mkdtempSync(join(tmpdir(), "msa-busy-"));
    dirs.push(dir);
    const path = join(dir, "msa.sqlite");

    const setup = expectOk(openSqliteRunStore(path), "open setup store");
    expectOk(setup.createRun(runFixture()), "createRun");
    setup.close();

    const impatient = expectOk(openSqliteRunStore(path, { busyTimeoutMs: 25 }), "open impatient store");
    open.push(impatient);

    const blocker = new SqliteDatabase(path);
    blocker.exec("BEGIN IMMEDIATE");
    try {
      const outcome = impatient.appendEvent(runFixture().id, statusDraft("ev_blocked", "running"));

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe("E_STORE_BUSY");
      }
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }

    // The refusal is a delay, not damage: the same append works afterwards.
    expectOk(impatient.appendEvent(runFixture().id, statusDraft("ev_blocked", "running")), "retry");
  });
});

describe("two writers on one file", () => {
  it("both land their appends instead of colliding on seq or failing with SQLITE_BUSY", () => {
    const { path, store: first } = freshDatabase();
    const second = expectOk(openSqliteRunStore(path), "open second store");
    open.push(second);

    expectOk(first.createRun(runFixture()), "createRun");

    for (let index = 0; index < 10; index += 1) {
      const mine = stepFixture({ id: `step_a_${String(index)}` });
      const theirs = stepFixture({ id: `step_b_${String(index)}` });

      expectOk(first.appendEvent(runFixture().id, stepCreatedDraft(mine)), "a");
      expectOk(second.appendEvent(runFixture().id, stepCreatedDraft(theirs)), "b");
    }

    const events = expectOk(first.listEvents(runFixture().id), "listEvents");
    expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 21 }, (_unused, index) => index + 1));
    expect(expectOk(first.getRun(runFixture().id), "getRun").steps).toHaveLength(20);
    expect(expectOk(second.getRun(runFixture().id), "getRun from the other connection").steps).toHaveLength(20);
  });
});
