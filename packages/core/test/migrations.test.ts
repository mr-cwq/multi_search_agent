import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { KNOWN_SCHEMA_VERSION, migrateDatabase } from "../src/index.js";

const dirs: string[] = [];

function freshPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "msa-migrate-"));
  dirs.push(dir);

  return join(dir, "msa.sqlite");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readVersion(path: string): number {
  const db = new Database(path);
  try {
    return db.pragma("user_version", { simple: true }) as number;
  } finally {
    db.close();
  }
}

describe("migrations", () => {
  it("brings an empty database to the known version and reports what it ran", () => {
    const path = freshPath();
    const report = migrateDatabase(path);

    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.applied.length).toBe(KNOWN_SCHEMA_VERSION);
      expect(report.value.applied[0]).toContain("0001");
      expect(report.value.version).toBe(KNOWN_SCHEMA_VERSION);
    }
    expect(readVersion(path)).toBe(KNOWN_SCHEMA_VERSION);
  });

  it("is a no-op on an up-to-date database", () => {
    const path = freshPath();
    expect(migrateDatabase(path).ok).toBe(true);

    const again = migrateDatabase(path);

    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.value.applied).toEqual([]);
      expect(again.value.version).toBe(KNOWN_SCHEMA_VERSION);
    }
  });

  it("applies only what an older database is missing", () => {
    const path = freshPath();
    expect(migrateDatabase(path).ok).toBe(true);

    // Rewind to what the first release of the schema looked like: the init
    // migration applied, the later ones not. This is the "old database" case.
    const db = new Database(path);
    db.exec("DROP INDEX steps_by_run_status");
    db.prepare("DELETE FROM schema_migrations WHERE version > 1").run();
    db.pragma("user_version = 1");
    db.close();

    const report = migrateDatabase(path);

    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.applied).toEqual(["0002-steps-by-status"]);
      expect(report.value.version).toBe(KNOWN_SCHEMA_VERSION);
    }
    expect(readVersion(path)).toBe(KNOWN_SCHEMA_VERSION);
  });

  it("refuses to run when the database was written by a newer build", () => {
    const path = freshPath();
    expect(migrateDatabase(path).ok).toBe(true);
    const db = new Database(path);
    db.pragma(`user_version = ${String(KNOWN_SCHEMA_VERSION + 1)}`);
    db.close();

    const report = migrateDatabase(path);

    expect(report.ok).toBe(false);
    if (!report.ok) {
      expect(report.error.code).toBe("E_STORE_SCHEMA_TOO_NEW");
      expect(report.error.details?.["databaseVersion"]).toBe(String(KNOWN_SCHEMA_VERSION + 1));
    }
  });

  it("refuses to run when an applied migration's checksum no longer matches", () => {
    const path = freshPath();
    expect(migrateDatabase(path).ok).toBe(true);
    const db = new Database(path);
    db.prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1").run("tampered");
    db.close();

    const report = migrateDatabase(path);

    expect(report.ok).toBe(false);
    if (!report.ok) {
      expect(report.error.code).toBe("E_STORE_CONFLICT");
      expect(report.error.message).toContain("0001");
    }
  });

  it("does not leave a half-applied database behind when a migration fails", () => {
    const path = freshPath();
    const db = new Database(path);
    db.exec("CREATE TABLE runs (id TEXT PRIMARY KEY)");
    db.close();

    const report = migrateDatabase(path);

    expect(report.ok).toBe(false);
    if (!report.ok) {
      expect(report.error.code).toBe("E_STORE_CONFLICT");
    }
    expect(readVersion(path)).toBe(0);
  });
});
