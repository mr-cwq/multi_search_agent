import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createMemoryEvidenceStore } from "../src/adapters/memory/evidence-store.js";
import { appError } from "../src/domain/errors.js";
import type { AppError } from "../src/domain/errors.js";
import type { Document, Evidence, PassageDraft } from "../src/domain/evidence.js";
import { err, ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { EvidenceStore } from "../src/ports/evidence-store.js";

import { EVIDENCE_STORE_CONTRACT_CASES } from "./support/evidence-store-contract.js";

/**
 * A contract suite that cannot fail proves nothing. Every case in the suite is
 * therefore run once more against a store sabotaged in exactly the way that
 * case exists to catch; if the case still passes, the assertion is not load
 * bearing and this file goes red.
 */
type Flaw =
  | "dropped-document"
  | "no-url-dedupe"
  | "last-ingest-wins"
  | "merge-on-reingest"
  | "accept-any-passage"
  | "renormalised-text"
  | "duplicate-anchor-ok"
  | "ignore-id-reuse"
  | "refuse-appends"
  | "invent-document"
  | "skip-validation"
  | "live-objects"
  | "with-delete"
  | "forget-rollback";

const FLAWS: readonly Flaw[] = [
  "dropped-document",
  "no-url-dedupe",
  "last-ingest-wins",
  "merge-on-reingest",
  "accept-any-passage",
  "renormalised-text",
  "duplicate-anchor-ok",
  "ignore-id-reuse",
  "refuse-appends",
  "invent-document",
  "skip-validation",
  "live-objects",
  "with-delete",
  "forget-rollback",
];

/** Which sabotage each case must not survive. Every case needs at least one. */
const SENSITIVITY: Readonly<Record<string, readonly Flaw[]>> = {
  "stores a page and its passages together, answering with what it wrote": ["dropped-document"],
  "stores one URL once, whatever its spelling": ["no-url-dedupe"],
  "keeps the first text and the first passages when a page comes back changed": [
    "last-ingest-wins",
    "merge-on-reingest",
  ],
  "refuses a passage that does not sit at its offset, and stores no half page": ["accept-any-passage"],
  "slices the stored text back to the quote, and only at the right offset": ["renormalised-text"],
  "refuses a second record of the same passage, by anchor or by id": ["duplicate-anchor-ok", "ignore-id-reuse"],
  "appends a passage at a new offset and reads it back with the document's facts": [
    "refuse-appends",
    "ignore-id-reuse",
  ],
  "reports an unknown document and an unknown passage instead of inventing one": ["invent-document"],
  "refuses a page with no text, no html hash, or a bad byte count": ["skip-validation"],
  "keeps two pages apart, and answers for a URL it never stored": ["no-url-dedupe", "invent-document"],
  "hands out frozen documents and passages": ["live-objects"],
  "exposes no way to delete or rewrite what it stored": ["with-delete"],
  "commits a transaction that succeeds and rolls back one that fails or throws": ["forget-rollback"],
};

function fakeDocument(documentId: string): Document {
  return {
    id: documentId,
    url: "https://example.com/fake",
    urlHash: "0".repeat(64),
    text: "fake",
    htmlHash: "sha256:fake",
    bytes: 0,
    fetchedAt: 0,
  };
}

function fakeEvidence(documentId: string, draft: PassageDraft): Evidence {
  return {
    id: draft.id,
    documentId,
    url: "https://example.com/fake",
    quote: draft.quote,
    offset: draft.offset,
    contentHash: "0".repeat(64),
    publishedAt: draft.publishedAt,
    fetchedAt: 0,
  };
}

function flawedStore(flaw: Flaw): EvidenceStore {
  const base = createMemoryEvidenceStore();
  const store: EvidenceStore = { ...base };
  let ingests = 0;

  switch (flaw) {
    case "dropped-document": {
      // Says yes, keeps nothing the caller can read again.
      store.storePage = (page) => createMemoryEvidenceStore().storePage(page);
      break;
    }
    case "no-url-dedupe": {
      // Every fetch is a new page: the URL stops being the identity.
      store.storePage = (page) => {
        ingests += 1;

        return base.storePage({ ...page, url: `${page.url}?fetch=${String(ingests)}` });
      };
      break;
    }
    case "last-ingest-wins": {
      // Reports the newest reading as if it were the stored one.
      store.storePage = (page) => {
        const stored = base.storePage(page);
        if (!stored.ok || stored.value.created) {
          return stored;
        }

        return ok({
          ...stored.value,
          document: { ...stored.value.document, text: page.text, fetchedAt: page.fetchedAt },
          textDiffers: false,
        });
      };
      break;
    }
    case "merge-on-reingest": {
      // A second fetch quietly enriches the document with its own passages.
      store.storePage = (page) => {
        const stored = base.storePage(page);
        if (!stored.ok || stored.value.created) {
          return stored;
        }

        for (const draft of page.evidence) {
          base.appendEvidence(stored.value.document.id, draft);
        }

        return stored;
      };
      break;
    }
    case "accept-any-passage": {
      // Believes the offset it is handed instead of checking it.
      store.storePage = (page) =>
        base.storePage({
          ...page,
          evidence: page.evidence.map((draft) => ({ ...draft, offset: page.text.indexOf(draft.quote) })),
        });
      break;
    }
    case "renormalised-text": {
      // Hands back a text whose whitespace was collapsed after the offsets were
      // measured: the quotes are still there, only not where they were.
      store.getDocument = (documentId) => {
        const found = base.getDocument(documentId);

        return found.ok ? ok({ ...found.value, text: found.value.text.replace(/\s+/gu, " ") }) : found;
      };
      break;
    }
    case "duplicate-anchor-ok": {
      // Says yes to a passage it could not store.
      store.appendEvidence = (documentId, draft) => {
        const written = base.appendEvidence(documentId, draft);

        return written.ok ? written : ok(fakeEvidence(documentId, draft));
      };
      break;
    }
    case "ignore-id-reuse": {
      // Remints the id, so one passage can end up with two names.
      store.appendEvidence = (documentId, draft) => {
        ingests += 1;

        return base.appendEvidence(documentId, { ...draft, id: `${draft.id}-${String(ingests)}` });
      };
      break;
    }
    case "refuse-appends": {
      store.appendEvidence = () => err(appError("E_STORE_CONFLICT", "not today"));
      break;
    }
    case "invent-document": {
      store.getDocument = (documentId) => {
        const found = base.getDocument(documentId);

        return found.ok ? found : ok(fakeDocument(documentId));
      };
      store.findDocumentByUrl = (url) => {
        const found = base.findDocumentByUrl(url);

        return found.ok && found.value === null ? ok(fakeDocument("doc_aaaaaaaaaaaa")) : found;
      };
      break;
    }
    case "skip-validation": {
      // Repairs a page it should have refused.
      store.storePage = (page) =>
        base.storePage({
          ...page,
          text: page.text === "" ? " " : page.text,
          htmlHash: page.htmlHash === "" ? "sha256:none" : page.htmlHash,
          bytes: page.bytes < 0 ? 0 : page.bytes,
        });
      break;
    }
    case "live-objects": {
      // Hands out copies, so "read the document" quietly becomes "edit it".
      store.getDocument = (documentId) => {
        const found = base.getDocument(documentId);

        return found.ok ? ok({ ...found.value }) : found;
      };
      store.listEvidence = (documentId) => {
        const found = base.listEvidence(documentId);

        return found.ok ? ok(found.value.map((passage) => ({ ...passage }))) : found;
      };
      break;
    }
    case "with-delete": {
      return Object.assign(store, { deleteDocument: () => ok(undefined) });
    }
    case "forget-rollback": {
      // Runs the body with no unit around it: failures leave their writes behind.
      store.transaction = <T,>(work: () => Result<T, AppError>): Result<T, AppError> => work();
      break;
    }
  }

  return store;
}

async function failuresOf(flaw: Flaw): Promise<Set<string>> {
  const failing = new Set<string>();

  for (const contractCase of EVIDENCE_STORE_CONTRACT_CASES) {
    try {
      await contractCase.run(flawedStore(flaw));
    } catch {
      failing.add(contractCase.name);
    }
  }

  return failing;
}

describe("contract sensitivity", () => {
  it("demands a declared flaw for every case, and no phantom entries", () => {
    const names = new Set(EVIDENCE_STORE_CONTRACT_CASES.map((contractCase) => contractCase.name));

    assert.ok(names.size >= 12, `the suite covers ${names.size} cases, the ticket asks for 12`);
    for (const name of names) {
      assert.ok(SENSITIVITY[name] !== undefined && SENSITIVITY[name].length > 0, `${name} declares no flaw`);
    }
    for (const declared of Object.keys(SENSITIVITY)) {
      assert.ok(names.has(declared), `${declared} is not a case in the suite`);
    }
  });

  it("makes every case fail once its subject is sabotaged", async () => {
    const failingByFlaw = new Map<Flaw, Set<string>>();
    for (const flaw of FLAWS) {
      failingByFlaw.set(flaw, await failuresOf(flaw));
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

  it("sabotages only what it claims, so the honest store still passes", async () => {
    for (const flaw of FLAWS) {
      const failing = await failuresOf(flaw);
      assert.ok(failing.size < EVIDENCE_STORE_CONTRACT_CASES.length, `${flaw} broke every case at once`);
    }

    for (const contractCase of EVIDENCE_STORE_CONTRACT_CASES) {
      await contractCase.run(createMemoryEvidenceStore());
    }
  });
});
