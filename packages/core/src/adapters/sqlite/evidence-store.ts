import type Sqlite from "better-sqlite3";

import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import type { Document, Evidence, PageIngest, PassageDraft, StoredPage } from "../../domain/evidence.js";
import { acceptPassage, checkPage, inOffsetOrder } from "../../domain/passage.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { EvidenceStore } from "../../ports/evidence-store.js";

import { documentIdentity } from "../ids/document-id.js";
import { quoteHash } from "../ids/evidence-id.js";
import { sha256Hex } from "../ids/hash.js";
import { deepFreeze } from "../shared/deep-freeze.js";
import { openDatabase, readPragmas } from "./database.js";
import type { OpenDatabaseOptions } from "./database.js";
import { migrateOn } from "./migrations.js";

interface DocumentRow {
  readonly id: string;
  readonly url: string;
  readonly url_hash: string;
  readonly text: string;
  readonly html_hash: string;
  readonly bytes: number;
  readonly fetched_at: number;
}

interface EvidenceRow {
  readonly id: string;
  readonly char_offset: number;
  readonly quote: string;
  readonly published_at: number | null;
}

/** One evidence row and the document it was read from, joined in a single read. */
interface EvidenceJoinRow extends DocumentRow {
  readonly evidence_id: string;
  readonly char_offset: number;
  readonly quote: string;
  readonly published_at: number | null;
}

/** The port, plus what only a durable store can answer: how and when to close it. */
export interface SqliteEvidenceStore extends EvidenceStore {
  close(): void;
  /** `"wal"` in normal operation; asserted by the adapter's tests. */
  journalMode(): string;
  busyTimeout(): number;
}

function missingDocument(documentId: string): AppError {
  return appError("E_STORE_NOT_FOUND", `document ${documentId} is not stored`, { documentId });
}

function missingEvidence(evidenceId: string): AppError {
  return appError("E_STORE_NOT_FOUND", `evidence ${evidenceId} is not stored`, { evidenceId });
}

function toDocument(row: DocumentRow): Document {
  return {
    id: row.id,
    url: row.url,
    urlHash: row.url_hash,
    text: row.text,
    htmlHash: row.html_hash,
    bytes: row.bytes,
    fetchedAt: row.fetched_at,
  };
}

/**
 * A passage is stored once, as a row; the page's facts (URL, fetch time, the
 * digest of the text) are the document's, so they are read from the document
 * rather than copied into every row where they could drift.
 */
function toEvidence(document: Document, row: EvidenceRow): Evidence {
  return {
    id: row.id,
    documentId: document.id,
    url: document.url,
    quote: row.quote,
    offset: row.char_offset,
    contentHash: sha256Hex(document.text),
    publishedAt: row.published_at,
    fetchedAt: document.fetchedAt,
  };
}

function createStore(db: Sqlite.Database): SqliteEvidenceStore {
  let depth = 0;

  const selectDocumentById = db.prepare("SELECT * FROM documents WHERE id = ?");
  const selectDocumentByUrlHash = db.prepare("SELECT * FROM documents WHERE url_hash = ?");
  const insertDocument = db.prepare(
    `INSERT INTO documents (id, url, url_hash, text, html_hash, bytes, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertEvidence = db.prepare(
    `INSERT INTO evidence (id, document_id, char_offset, quote, quote_hash, published_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const selectEvidenceByDocument = db.prepare(
    `SELECT id, char_offset, quote, published_at FROM evidence
     WHERE document_id = ? ORDER BY char_offset, id`,
  );
  const selectEvidenceById = db.prepare(
    `SELECT e.id AS evidence_id, e.char_offset AS char_offset, e.quote AS quote,
            e.published_at AS published_at, d.id AS id, d.url AS url,
            d.url_hash AS url_hash, d.text AS text, d.html_hash AS html_hash,
            d.bytes AS bytes, d.fetched_at AS fetched_at
     FROM evidence e JOIN documents d ON d.id = e.document_id
     WHERE e.id = ?`,
  );

  /**
   * One unit of work with the write lock taken *before* the body reads: a page
   * is deduplicated by a read and then inserted, and two writers must not both
   * see "not there yet". Same manual nesting as the run store, for the same
   * reason: a nested call joins the outer unit instead of opening a second one.
   *
   * A body that reports a failure rolls its writes back — a refused page must
   * not leave half a document behind.
   */
  function atomically<T>(body: () => Result<T, AppError>): Result<T, AppError> {
    if (depth > 0) {
      return body();
    }

    db.exec("BEGIN IMMEDIATE");
    depth += 1;
    try {
      const outcome = body();
      db.exec(outcome.ok ? "COMMIT" : "ROLLBACK");

      return outcome;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      depth -= 1;
    }
  }

  /**
   * The schema is the last word on what may be stored: a failed UNIQUE is a
   * conflict between two writers or two identities, never a bug to be retried,
   * and it must not surface as `E_INTERNAL`.
   */
  function writeFailure(action: string, error: unknown): AppError {
    const reason = error instanceof Error ? error.message : String(error);
    const code =
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";

    if (code.startsWith("SQLITE_BUSY")) {
      return appError("E_STORE_BUSY", `${action} waited too long for the write lock`, { action, reason });
    }
    if (code.startsWith("SQLITE_CONSTRAINT")) {
      return appError("E_STORE_CONFLICT", `${action} was refused by the schema: ${reason}`, {
        action,
        reason,
      });
    }

    return appError("E_INTERNAL", `${action} failed: ${reason}`, { action });
  }

  function evidenceOf(document: Document): readonly Evidence[] {
    const rows = selectEvidenceByDocument.all(document.id) as EvidenceRow[];

    return deepFreeze(rows.map((row) => toEvidence(document, row)));
  }

  function storePageLocked(page: PageIngest): Result<StoredPage, AppError> {
    const identity = documentIdentity(page.url);
    if (!identity.ok) {
      return identity;
    }

    const refusedPage = checkPage(page);
    if (refusedPage !== null) {
      return err(refusedPage);
    }

    const stored = selectDocumentByUrlHash.get(identity.value.urlHash) as DocumentRow | undefined;
    if (stored !== undefined) {
      const document = deepFreeze(toDocument(stored));

      return ok(
        deepFreeze<StoredPage>({
          document,
          evidence: evidenceOf(document),
          created: false,
          textDiffers: document.text !== page.text,
        }),
      );
    }

    const document = deepFreeze<Document>({
      id: identity.value.id,
      url: identity.value.url,
      urlHash: identity.value.urlHash,
      text: page.text,
      htmlHash: page.htmlHash,
      bytes: page.bytes,
      fetchedAt: page.fetchedAt,
    });

    insertDocument.run(
      document.id,
      document.url,
      document.urlHash,
      document.text,
      document.htmlHash,
      document.bytes,
      document.fetchedAt,
    );

    // Checked and written inside the same unit: a page that cannot be stored
    // whole leaves no half document behind.
    const written: Evidence[] = [];
    for (const draft of page.evidence) {
      const passage = acceptPassage(document, draft, sha256Hex);
      if (!passage.ok) {
        return passage;
      }

      insertEvidence.run(
        passage.value.id,
        document.id,
        passage.value.offset,
        passage.value.quote,
        quoteHash(passage.value.quote),
        passage.value.publishedAt,
      );
      written.push(passage.value);
    }

    return ok(
      deepFreeze<StoredPage>({
        document,
        evidence: deepFreeze(inOffsetOrder(written)),
        created: true,
        textDiffers: false,
      }),
    );
  }

  function storePage(page: PageIngest): Result<StoredPage, AppError> {
    try {
      return atomically(() => storePageLocked(page));
    } catch (error) {
      return err(writeFailure(`storing ${page.url}`, error));
    }
  }

  function appendEvidenceLocked(documentId: string, draft: PassageDraft): Result<Evidence, AppError> {
    const row = selectDocumentById.get(documentId) as DocumentRow | undefined;
    if (row === undefined) {
      return err(missingDocument(documentId));
    }

    const document = toDocument(row);
    const passage = acceptPassage(document, draft, sha256Hex);
    if (!passage.ok) {
      return passage;
    }

    insertEvidence.run(
      passage.value.id,
      document.id,
      passage.value.offset,
      passage.value.quote,
      quoteHash(passage.value.quote),
      passage.value.publishedAt,
    );

    return ok(deepFreeze(passage.value));
  }

  function appendEvidence(documentId: string, draft: PassageDraft): Result<Evidence, AppError> {
    try {
      return atomically(() => appendEvidenceLocked(documentId, draft));
    } catch (error) {
      return err(writeFailure(`appending ${draft.id} to ${documentId}`, error));
    }
  }

  function getDocument(documentId: string): Result<Document, AppError> {
    const row = selectDocumentById.get(documentId) as DocumentRow | undefined;

    return row === undefined ? err(missingDocument(documentId)) : ok(deepFreeze(toDocument(row)));
  }

  function findDocumentByUrl(rawUrl: string): Result<Document | null, AppError> {
    const identity = documentIdentity(rawUrl);
    if (!identity.ok) {
      return identity;
    }

    const row = selectDocumentByUrlHash.get(identity.value.urlHash) as DocumentRow | undefined;

    return ok(row === undefined ? null : deepFreeze(toDocument(row)));
  }

  function getEvidence(evidenceId: string): Result<Evidence, AppError> {
    const row = selectEvidenceById.get(evidenceId) as EvidenceJoinRow | undefined;
    if (row === undefined) {
      return err(missingEvidence(evidenceId));
    }

    return ok(
      deepFreeze(
        toEvidence(toDocument(row), {
          id: row.evidence_id,
          char_offset: row.char_offset,
          quote: row.quote,
          published_at: row.published_at,
        }),
      ),
    );
  }

  function listEvidence(documentId: string): Result<readonly Evidence[], AppError> {
    const row = selectDocumentById.get(documentId) as DocumentRow | undefined;
    if (row === undefined) {
      return err(missingDocument(documentId));
    }

    return ok(evidenceOf(toDocument(row)));
  }

  function transaction<T>(work: () => Result<T, AppError>): Result<T, AppError> {
    if (depth > 0) {
      return work();
    }

    db.exec("BEGIN IMMEDIATE");
    depth += 1;
    try {
      const outcome = work();
      db.exec(outcome.ok ? "COMMIT" : "ROLLBACK");

      return outcome;
    } catch (error) {
      db.exec("ROLLBACK");

      return err(writeFailure("transaction body threw", error));
    } finally {
      depth -= 1;
    }
  }

  return {
    storePage,
    appendEvidence,
    getDocument,
    findDocumentByUrl,
    getEvidence,
    listEvidence,
    transaction,
    close: () => {
      db.close();
    },
    journalMode: () => readPragmas(db).journalMode,
    busyTimeout: () => readPragmas(db).busyTimeoutMs,
  };
}

/**
 * Opens a database, brings it up to this build's schema, and hands back the
 * store. A database from a newer build, or one whose applied migrations have
 * been edited, is refused rather than opened.
 */
export function openSqliteEvidenceStore(
  path: string,
  options: OpenDatabaseOptions = {},
): Result<SqliteEvidenceStore, AppError> {
  const opened = openDatabase(path, options);
  if (!opened.ok) {
    return opened;
  }

  const db = opened.value;
  const migrated = migrateOn(db, path);
  if (!migrated.ok) {
    db.close();

    return migrated;
  }

  return ok(createStore(db));
}
