import type { AppError } from "../../domain/errors.js";
import { appError } from "../../domain/errors.js";
import type { Document, Evidence, PageIngest, PassageDraft, StoredPage } from "../../domain/evidence.js";
import { acceptPassage, checkPage, inOffsetOrder } from "../../domain/passage.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { EvidenceStore } from "../../ports/evidence-store.js";

import { documentIdentity } from "../ids/document-id.js";
import { quoteHash } from "../ids/evidence-id.js";
import { sha256Hex } from "../ids/hash.js";
import { deepFreeze } from "../shared/deep-freeze.js";

interface DocumentState {
  /** Frozen: what reads hand out. */
  readonly document: Document;
  readonly evidence: Evidence[];
  /** `offset:quoteHash` -> the evidence id that occupies that anchor. */
  readonly anchors: Map<string, string>;
}

interface PassageHandle {
  readonly documentId: string;
  readonly anchor: string;
}

/** The unique key the store enforces, spelled as one string so a map can hold it. */
function anchorOf(offset: number, quote: string): string {
  return `${String(offset)}:${quoteHash(quote)}`;
}

function missingDocument(documentId: string): AppError {
  return appError("E_STORE_NOT_FOUND", `document ${documentId} is not stored`, { documentId });
}

function anchorTaken(documentId: string, evidenceId: string, heldBy: string): AppError {
  return appError(
    "E_STORE_CONFLICT",
    `that passage of ${documentId} is already stored as ${heldBy}`,
    { documentId, evidenceId, heldBy },
  );
}

function cloneState(state: Map<string, DocumentState>): Map<string, DocumentState> {
  return new Map(
    [...state].map(([documentId, held]) => [
      documentId,
      { document: held.document, evidence: [...held.evidence], anchors: new Map(held.anchors) },
    ]),
  );
}

/**
 * The reference adapter: the contract in `ports/evidence-store.ts`, kept in
 * process memory. It is the adapter every other adapter is measured against, so
 * the rules it applies come from `domain/passage.ts` — this file only decides
 * where the bytes live and which map answers "is that anchor taken".
 *
 * Not durable and not shared across processes; restart behaviour belongs to the
 * SQLite adapter.
 */
export function createMemoryEvidenceStore(): EvidenceStore {
  let documents = new Map<string, DocumentState>();
  /** `evidenceId` -> what it names. Global: one id may not describe two passages. */
  let passagesById = new Map<string, PassageHandle>();

  function evidenceOf(state: DocumentState): readonly Evidence[] {
    return deepFreeze(inOffsetOrder(state.evidence));
  }

  function storePage(page: PageIngest): Result<StoredPage, AppError> {
    const identity = documentIdentity(page.url);
    if (!identity.ok) {
      return identity;
    }

    const refusedPage = checkPage(page);
    if (refusedPage !== null) {
      return err(refusedPage);
    }

    for (const stored of documents.values()) {
      if (stored.document.urlHash === identity.value.urlHash) {
        return ok(
          deepFreeze<StoredPage>({
            document: stored.document,
            evidence: evidenceOf(stored),
            created: false,
            textDiffers: stored.document.text !== page.text,
          }),
        );
      }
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

    // Everything is checked before anything is kept: a page is one unit.
    const accepted: Evidence[] = [];
    const anchors = new Map<string, string>();

    for (const draft of page.evidence) {
      const passage = acceptPassage(document, draft, sha256Hex);
      if (!passage.ok) {
        return passage;
      }

      const anchor = anchorOf(passage.value.offset, passage.value.quote);
      const taken = anchors.get(anchor);
      if (taken !== undefined) {
        return err(anchorTaken(document.id, passage.value.id, taken));
      }
      if (passagesById.has(passage.value.id)) {
        return err(
          appError("E_STORE_CONFLICT", `evidence id ${passage.value.id} already names another passage`, {
            evidenceId: passage.value.id,
          }),
        );
      }

      anchors.set(anchor, passage.value.id);
      accepted.push(passage.value);
    }

    documents.set(document.id, { document, evidence: accepted, anchors });
    for (const passage of accepted) {
      passagesById.set(passage.id, { documentId: document.id, anchor: anchorOf(passage.offset, passage.quote) });
    }

    return ok(
      deepFreeze<StoredPage>({
        document,
        evidence: deepFreeze(inOffsetOrder(accepted)),
        created: true,
        textDiffers: false,
      }),
    );
  }

  function appendEvidence(documentId: string, draft: PassageDraft): Result<Evidence, AppError> {
    const state = documents.get(documentId);
    if (state === undefined) {
      return err(missingDocument(documentId));
    }

    const passage = acceptPassage(state.document, draft, sha256Hex);
    if (!passage.ok) {
      return passage;
    }

    const anchor = anchorOf(passage.value.offset, passage.value.quote);
    const taken = state.anchors.get(anchor);
    if (taken !== undefined) {
      return err(anchorTaken(documentId, passage.value.id, taken));
    }
    if (passagesById.has(passage.value.id)) {
      return err(
        appError("E_STORE_CONFLICT", `evidence id ${passage.value.id} already names another passage`, {
          evidenceId: passage.value.id,
        }),
      );
    }

    const stored = deepFreeze(passage.value);
    state.evidence.push(stored);
    state.anchors.set(anchor, stored.id);
    passagesById.set(stored.id, { documentId, anchor });

    return ok(stored);
  }

  function getDocument(documentId: string): Result<Document, AppError> {
    const state = documents.get(documentId);

    return state === undefined ? err(missingDocument(documentId)) : ok(state.document);
  }

  function findDocumentByUrl(rawUrl: string): Result<Document | null, AppError> {
    const identity = documentIdentity(rawUrl);
    if (!identity.ok) {
      return identity;
    }

    for (const state of documents.values()) {
      if (state.document.urlHash === identity.value.urlHash) {
        return ok(state.document);
      }
    }

    return ok(null);
  }

  function getEvidence(evidenceId: string): Result<Evidence, AppError> {
    const named = passagesById.get(evidenceId);
    const state = named === undefined ? undefined : documents.get(named.documentId);
    const found =
      named === undefined || state === undefined
        ? undefined
        : state.evidence.find((passage) => passage.id === evidenceId);

    return found === undefined
      ? err(appError("E_STORE_NOT_FOUND", `evidence ${evidenceId} is not stored`, { evidenceId }))
      : ok(found);
  }

  function listEvidence(documentId: string): Result<readonly Evidence[], AppError> {
    const state = documents.get(documentId);

    return state === undefined ? err(missingDocument(documentId)) : ok(evidenceOf(state));
  }

  function transaction<T>(work: () => Result<T, AppError>): Result<T, AppError> {
    const savedDocuments = cloneState(documents);
    const savedPassages = new Map(passagesById);

    let outcome: Result<T, AppError>;
    try {
      outcome = work();
    } catch {
      documents = savedDocuments;
      passagesById = savedPassages;

      return err(appError("E_INTERNAL", "transaction body threw"));
    }

    if (!outcome.ok) {
      documents = savedDocuments;
      passagesById = savedPassages;
    }

    return outcome;
  }

  return {
    storePage,
    appendEvidence,
    getDocument,
    findDocumentByUrl,
    getEvidence,
    listEvidence,
    transaction,
  };
}
