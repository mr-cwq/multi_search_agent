import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { KNOWN_SCHEMA_VERSION, MIGRATIONS, checksumOf, migrateDatabase } from "../src/index.js";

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

/**
 * A database exactly as an older build left it: the first `version` migrations
 * applied from their own text, recorded the way `applyOne` records them. Built
 * here rather than by migrating and then unwinding, so "the stored checksum did
 * not change" is a comparison between two independent constructions.
 */
function applyPrefix(path: string, version: number): string[] {
  const db = new Database(path);
  try {
    const checksums: string[] = [];
    for (const migration of MIGRATIONS.slice(0, version)) {
      db.exec(migration.sql);
      const checksum = checksumOf(migration.sql);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(migration.version, migration.name, checksum, Date.now());
      checksums.push(checksum);
    }
    db.pragma(`user_version = ${String(version)}`);

    return checksums;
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
      expect(report.value.applied).toContain("0003-documents-and-evidence");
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

    // Rewind to what the 0.1.0 schema looked like before evidence existed: the
    // first two migrations applied, the documents and evidence tables gone. This
    // is the "old database" case the ticket names. Columns added by a later
    // migration go too — a rewind that left them behind would be a database that
    // never existed, and 0005 would fail on a column it had already added.
    const db = new Database(path);
    db.exec("DROP TABLE step_outputs");
    db.exec("DROP TABLE evidence");
    db.exec("DROP TABLE documents");
    db.exec("ALTER TABLE runs DROP COLUMN metrics_reported");
    db.prepare("DELETE FROM schema_migrations WHERE version > 2").run();
    db.pragma("user_version = 2");
    db.close();

    const report = migrateDatabase(path);

    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.applied).toEqual([
        "0003-documents-and-evidence",
        "0004-step-outputs",
        "0005-runs-metrics-reported",
      ]);
      expect(report.value.version).toBe(KNOWN_SCHEMA_VERSION);
    }
    expect(readVersion(path)).toBe(KNOWN_SCHEMA_VERSION);

    const migrated = new Database(path);
    try {
      const tables = migrated
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[];
      expect(tables.map((table) => table.name)).toEqual(
        expect.arrayContaining(["documents", "evidence", "step_outputs"]),
      );
    } finally {
      migrated.close();
    }
  });

  it("brings a database at 0003 up to this build without touching what 0001-0003 recorded", () => {
    const path = freshPath();
    const atThree = applyPrefix(path, 3);
    expect(atThree).toHaveLength(3);

    const report = migrateDatabase(path);

    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.applied).toEqual(["0004-step-outputs", "0005-runs-metrics-reported"]);
      expect(report.value.version).toBe(KNOWN_SCHEMA_VERSION);
    }

    // Append-only, seen from the record: the three rows a 0003 database had are
    // byte-for-byte what a 0004 database still has, so nothing was re-hashed to
    // make room for the new migration.
    const db = new Database(path);
    try {
      const rows = db.prepare("SELECT version, checksum FROM schema_migrations ORDER BY version").all() as {
        version: number;
        checksum: string;
      }[];
      expect(rows.slice(0, 3)).toEqual([
        { version: 1, checksum: atThree[0] },
        { version: 2, checksum: atThree[1] },
        { version: 3, checksum: atThree[2] },
      ]);
      expect(rows[3]?.checksum).toBe(checksumOf(MIGRATIONS[3]?.sql ?? ""));

      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'step_outputs'")
        .get() as { name: string } | undefined;
      expect(table?.name).toBe("step_outputs");
    } finally {
      db.close();
    }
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

  it("refuses to run when the evidence migration was edited after it was applied", () => {
    const path = freshPath();
    expect(migrateDatabase(path).ok).toBe(true);

    // The append-only rule, seen from the other side: what is recorded for 0003
    // is the digest of its text, so editing the text is indistinguishable from
    // rewriting the record — both are a database nobody can describe.
    const db = new Database(path);
    const stored = db
      .prepare("SELECT checksum FROM schema_migrations WHERE version = 3")
      .get() as { checksum: string } | undefined;
    expect(stored?.checksum).toBe(checksumOf(MIGRATIONS[2]?.sql ?? ""));
    db.prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 3").run(checksumOf(`${MIGRATIONS[2]?.sql ?? ""} edited`));
    db.close();

    const report = migrateDatabase(path);

    expect(report.ok).toBe(false);
    if (!report.ok) {
      expect(report.error.code).toBe("E_STORE_CONFLICT");
      expect(report.error.message).toContain("0003-documents-and-evidence");
    }
    expect(readVersion(path)).toBe(KNOWN_SCHEMA_VERSION);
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
