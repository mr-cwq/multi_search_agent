import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openSqliteEvidenceStore } from "../src/index.js";
import type { SqliteEvidenceStore } from "../src/index.js";
import { quoteHash } from "../src/adapters/ids/evidence-id.js";

import { DOC_URL, FIRST, SUB_QUOTE, pageFixture, passageFixture } from "./support/evidence-store-contract.js";
import { describeEvidenceStoreContract } from "./support/evidence-store-contract.js";
import { expectErr, expectOk } from "./support/run-store-contract.js";

const open: SqliteEvidenceStore[] = [];
const dirs: string[] = [];

interface Fresh {
  readonly path: string;
  readonly store: SqliteEvidenceStore;
}

function freshDatabase(): Fresh {
  const dir = mkdtempSync(join(tmpdir(), "msa-evidence-"));
  dirs.push(dir);
  const path = join(dir, "msa.sqlite");
  const store = expectOk(openSqliteEvidenceStore(path), "open store");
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

describeEvidenceStoreContract("sqlite", () => freshDatabase().store);

describe("sqlite pragmas", () => {
  it("runs in WAL mode with a busy timeout", () => {
    const { store } = freshDatabase();

    expect(store.journalMode()).toBe("wal");
    expect(store.busyTimeout()).toBeGreaterThan(0);
  });
});

describe("the schema is the last word", () => {
  it("lets the unique anchor index refuse a passage the store never saw", () => {
    const { path, store } = freshDatabase();
    const stored = expectOk(store.storePage(pageFixture({ evidence: [FIRST] })), "storePage");

    // A writer that does not go through the port: it takes the anchor the store
    // is about to use, under an id of its own. Only the index can catch this.
    const raw = new Database(path);
    try {
      raw
        .prepare(
          `INSERT INTO evidence (id, document_id, char_offset, quote, quote_hash, published_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("ev_99", stored.document.id, 4, SUB_QUOTE, quoteHash(SUB_QUOTE), null);
    } finally {
      raw.close();
    }

    const error = expectErr(
      store.appendEvidence(stored.document.id, passageFixture(SUB_QUOTE, "ev_04")),
      "E_STORE_CONFLICT",
      "appending a passage whose anchor another writer already took",
    );
    expect(error.message).toContain("UNIQUE");
    expect(expectOk(store.listEvidence(stored.document.id), "listEvidence")).toHaveLength(2);
  });

  it("lets the primary key refuse an id another passage already uses", () => {
    const { store } = freshDatabase();
    const stored = expectOk(store.storePage(pageFixture({ evidence: [FIRST] })), "storePage");

    const error = expectErr(
      store.appendEvidence(stored.document.id, passageFixture(SUB_QUOTE, FIRST.id)),
      "E_STORE_CONFLICT",
      "one id, two passages",
    );
    expect(error.message).toContain("UNIQUE");
  });
});

describe("two connections on one file", () => {
  it("agree on what a URL already is", () => {
    const { path, store: first } = freshDatabase();
    const second = expectOk(openSqliteEvidenceStore(path), "open the second store");
    open.push(second);

    const written = expectOk(first.storePage(pageFixture()), "first fetch");
    const again = expectOk(second.storePage(pageFixture()), "second fetch from the other connection");

    expect(again.created).toBe(false);
    expect(again.document.id).toBe(written.document.id);
    expect(expectOk(second.listEvidence(written.document.id), "listEvidence")).toHaveLength(3);
  });
});

describe("the document search", () => {
  it("finds a page by a spelling it was never stored under", () => {
    const { store } = freshDatabase();
    expectOk(store.storePage(pageFixture()), "storePage");

    const found = expectOk(store.findDocumentByUrl("HTTPS://Example.COM:443/node-sqlite/"), "find");

    expect(found?.url).toBe(DOC_URL);
  });
});
