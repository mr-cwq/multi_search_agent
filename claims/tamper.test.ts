import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openSqliteEvidenceStore } from "@msa/core";
import type { SqliteEvidenceStore } from "@msa/core";

import { claim, judge, seedInto } from "./support/bench.js";

/**
 * The same judgement, over a real file, after a real `UPDATE`.
 *
 * Every other case in this suite damages a store by decorating it, and a decorator
 * can only prove that the gate reads what it is handed. This one proves something
 * the decorator cannot: that the row the SQLite adapter writes is the row the gate
 * reads, so a migration that moved `char_offset` — the failure ADR-0020 calls both a
 * rejection reason and a storage alarm — is caught on the bytes, not on a fixture.
 *
 * It is a negative case by construction: nothing here is supposed to pass quietly.
 */

const dirs: string[] = [];
const open: SqliteEvidenceStore[] = [];

function freshPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "msa-claims-"));
  dirs.push(dir);

  return join(dir, "msa.sqlite");
}

afterEach(() => {
  for (const store of open.splice(0)) {
    store.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Opens the file, seeds the bench's pages, and closes it again: the store is not the point. */
function seededFile(path: string): void {
  const store = openSqliteEvidenceStore(path);
  assert.ok(store.ok);

  seedInto(store.value);
  store.value.close();
}

describe("a real store someone edited", () => {
  it("catches an offset a bad migration moved, and refuses only the passage it moved", () => {
    const path = freshPath();
    seededFile(path);

    // The migration: one passage's char_offset is a character past where it sits.
    const db = new Database(path);
    const changed = db.prepare("UPDATE evidence SET char_offset = char_offset + 1 WHERE id = ?").run("ev_weight");
    db.close();
    expect(changed.changes).toBe(1);

    const reopened = openSqliteEvidenceStore(path);
    assert.ok(reopened.ok);
    open.push(reopened.value);

    const judged = judge(
      [
        { title: "Ranking", claims: [claim("bm25 ranks rows.", [1])] },
        { title: "Weighting", claims: [claim("A column weight changes the winner.", [2])] },
        { title: "Index", claims: [claim("An inverted index of tokens.", [3]), claim("Trigrams index substrings.", [4])] },
      ],
      { evidence: reopened.value },
    );

    expect(judged.outcome).toBe("succeeded");
    expect(judged.unsupported).toEqual([
      { text: "A column weight changes the winner.", reason: "offset_mismatch", cites: [2], section: "Weighting" },
    ]);
    expect(judged.byReason).toEqual({
      no_citation: 0,
      missing_evidence: 0,
      offset_mismatch: 1,
      source_gone: 0,
    });
    // The three passages nobody touched still resolve, and still hold their numbers:
    // the tamper costs one claim, it does not invalidate the report. One refusal of
    // four offers is under the recovery floor, so the run still ends `succeeded` — the
    // red here is in the report (`unsupportedTotal`, `citationResolveRatio`), not in
    // the run's status.
    expect(judged.kept).toBe(3);
    expect(judged.report?.stats.unsupportedTotal).toBe(1);
    expect(judged.report?.citations.map((entry) => [entry.n, entry.evidenceId])).toEqual([
      [1, "ev_rank"],
      [2, "ev_index"],
      [3, "ev_trigram"],
    ]);
    expect(judged.report?.stats.citationResolveRatio).toBeCloseTo(3 / 4);
  });
});
