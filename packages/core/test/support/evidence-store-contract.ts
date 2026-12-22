import assert from "node:assert/strict";

import { describe, it } from "vitest";

import type { AppError } from "../../src/domain/errors.js";
import type { Evidence, PageIngest, PassageDraft } from "../../src/domain/evidence.js";
import type { Result } from "../../src/domain/result.js";
import type { EvidenceStore } from "../../src/ports/evidence-store.js";

import { expectErr, expectOk } from "./run-store-contract.js";

/**
 * The EvidenceStore contract, as data rather than as one adapter's test file.
 * The memory adapter runs it today; the SQLite adapter must run the exact same
 * cases, which is what makes the contract the asset and the adapters the
 * replaceable part.
 *
 * Offsets and quotes below are worked out by hand from {@link TEXT}; nothing is
 * recomputed the way a store computes it, or both sides could be wrong together.
 * The companion `evidence-store.sensitivity.test.ts` proves every case can fail.
 */

const AT = 1766400000000;

export const DOC_URL = "https://example.com/node-sqlite";

/** Three paragraphs, so offsets are real numbers rather than 0 and 1. */
export const TEXT = [
  "The node:sqlite module is experimental.",
  "",
  "It is stable enough to read a database, but its API may still change.",
  "",
  "Deleting the file while a connection is open is not supported.",
].join("\n");

export const FIRST_QUOTE = "The node:sqlite module is experimental.";
export const SECOND_QUOTE = "It is stable enough to read a database, but its API may still change.";
export const THIRD_QUOTE = "Deleting the file while a connection is open is not supported.";
/** A sub-phrase at a new offset, for "one more passage from the same page". */
export const SUB_QUOTE = "node:sqlite";

function offsetOf(quote: string): number {
  const offset = TEXT.indexOf(quote);
  assert.ok(offset >= 0, `the fixture text must contain ${quote}`);

  return offset;
}

export function passageFixture(quote: string, id: string, publishedAt: number | null = null): PassageDraft {
  return { id, quote, offset: offsetOf(quote), publishedAt };
}

export const FIRST = passageFixture(FIRST_QUOTE, "ev_01");
export const SECOND = passageFixture(SECOND_QUOTE, "ev_02", AT - 86_400_000);
export const THIRD = passageFixture(THIRD_QUOTE, "ev_03");

export function pageFixture(overrides: Partial<PageIngest> = {}): PageIngest {
  return {
    url: DOC_URL,
    text: TEXT,
    htmlHash: "sha256:0f1e2d",
    bytes: 2048,
    fetchedAt: AT,
    evidence: [FIRST, SECOND, THIRD],
    ...overrides,
  };
}

/** The same page a day later, read out of different HTML: same words, same offsets. */
export function laterPage(overrides: Partial<PageIngest> = {}): PageIngest {
  return pageFixture({
    htmlHash: "sha256:9a8b7c",
    bytes: 2101,
    fetchedAt: AT + 86_400_000,
    ...overrides,
  });
}

function expectSameStoredPassages(evidence: readonly Evidence[], what: string): void {
  assert.deepEqual(
    evidence.map((passage) => passage.id),
    ["ev_01", "ev_02", "ev_03"],
    `${what}: three passages, in offset order`,
  );
  assert.deepEqual(
    evidence.map((passage) => passage.offset),
    [offsetOf(FIRST_QUOTE), offsetOf(SECOND_QUOTE), offsetOf(THIRD_QUOTE)],
    `${what}: offsets point at the quoted paragraphs`,
  );
}

export interface EvidenceStoreContractCase {
  readonly name: string;
  run(store: EvidenceStore): void | Promise<void>;
}

export const EVIDENCE_STORE_CONTRACT_CASES: readonly EvidenceStoreContractCase[] = [
  {
    name: "stores a page and its passages together, answering with what it wrote",
    run(store) {
      const stored = expectOk(store.storePage(pageFixture()), "storePage");

      assert.equal(stored.created, true, "the first fetch of a URL creates the document");
      assert.equal(stored.textDiffers, false, "a document that was just written is not stale");
      assert.match(stored.document.id, /^doc_[0-9a-f]{12}$/u, "the document id is derived from the URL digest");
      assert.equal(stored.document.url, DOC_URL, "the URL is stored in canonical form");
      assert.match(stored.document.urlHash, /^[0-9a-f]{64}$/u, "the url hash is a full digest");
      assert.equal(stored.document.fetchedAt, AT, "the fetch time is the caller's clock");
      assert.equal(stored.document.bytes, 2048, "the byte count is kept as read");

      expectSameStoredPassages(stored.evidence, "what storePage answered");
      for (const passage of stored.evidence) {
        assert.equal(passage.documentId, stored.document.id, "every passage names its document");
        assert.equal(passage.url, DOC_URL, "every passage can be printed without the document");
        assert.match(passage.contentHash, /^[0-9a-f]{64}$/u, "the content hash is a full digest");
      }
      assert.equal(stored.evidence[0]?.publishedAt, null, "a source that said nothing about publication says null");
      assert.equal(stored.evidence[1]?.publishedAt, AT - 86_400_000, "a stated publication time is kept");

      const read = expectOk(store.listEvidence(stored.document.id), "listEvidence");
      expectSameStoredPassages(read, "what was read back");
      assert.equal(read[0]?.contentHash, read[2]?.contentHash, "one text, one content hash");
    },
  },
  {
    name: "stores one URL once, whatever its spelling",
    run(store) {
      const first = expectOk(
        store.storePage(pageFixture({ url: "HTTPS://Example.COM:443/node-sqlite/?utm_source=newsletter#intro" })),
        "first fetch",
      );
      const again = expectOk(store.storePage(laterPage()), "second fetch");

      assert.equal(again.created, false, "a URL already stored is not created twice");
      assert.equal(again.document.id, first.document.id, "both spellings are one document");
      assert.equal(again.document.fetchedAt, AT, "the first fetch keeps the fetch time");
      assert.equal(again.document.htmlHash, "sha256:0f1e2d", "the first fetch keeps the HTML it was read from");
      assert.equal(again.textDiffers, false, "the same words are not a changed page");
      expectSameStoredPassages(again.evidence, "the passages of the second fetch");
      expectSameStoredPassages(expectOk(store.listEvidence(first.document.id), "listEvidence"), "one set");
    },
  },
  {
    name: "keeps the first text and the first passages when a page comes back changed",
    run(store) {
      const first = expectOk(store.storePage(pageFixture()), "first fetch");
      const changed = expectOk(
        store.storePage(
          laterPage({
            text: `${TEXT}\n\nA sentence added after the article was first read.`,
            evidence: [passageFixture(SUB_QUOTE, "ev_98")],
          }),
        ),
        "second fetch",
      );

      assert.equal(changed.created, false, "the document already existed");
      assert.equal(changed.textDiffers, true, "the store says the page has changed under it");
      assert.equal(changed.document.text, TEXT, "the text the offsets were measured in is not rewritten");
      assert.equal(changed.document.fetchedAt, AT, "nor is the fetch time it was recorded with");

      expectSameStoredPassages(changed.evidence, "the stored passages");
      expectErr(store.getEvidence("ev_98"), "E_STORE_NOT_FOUND", "a passage only the second reading carried");

      const extra = expectOk(
        store.appendEvidence(first.document.id, passageFixture("node:sqlite", "ev_04")),
        "one more passage from the same text",
      );
      assert.equal(extra.id, "ev_04", "the new passage is stored");
      assert.equal(expectOk(store.listEvidence(first.document.id), "listEvidence").length, 4, "four passages now");
    },
  },
  {
    name: "refuses a passage that does not sit at its offset, and stores no half page",
    run(store) {
      const misfiled = { ...SECOND, offset: offsetOf(SECOND_QUOTE) + 1 };
      const error = expectErr(
        store.storePage(pageFixture({ evidence: [FIRST, misfiled] })),
        "E_INPUT_INVALID_VALUE",
        "a passage one character off",
      );

      assert.equal(error.details?.["reason"], "quote_not_at_offset", "the refusal says what is wrong");
      assert.equal(error.details?.["evidenceId"], "ev_02", "and which passage");

      assert.equal(expectOk(store.findDocumentByUrl(DOC_URL), "findDocumentByUrl"), null, "the refused page left no document");
    },
  },
  {
    name: "slices the stored text back to the quote, and only at the right offset",
    run(store) {
      const stored = expectOk(store.storePage(pageFixture()), "storePage");
      const document = expectOk(store.getDocument(stored.document.id), "getDocument");

      for (const passage of stored.evidence) {
        assert.equal(
          document.text.slice(passage.offset, passage.offset + passage.quote.length),
          passage.quote,
          `${passage.id}: quote and offset agree with the stored text`,
        );
        assert.notEqual(
          document.text.slice(passage.offset + 1, passage.offset + 1 + passage.quote.length),
          passage.quote,
          `${passage.id}: one character off does not match`,
        );
      }
    },
  },
  {
    name: "refuses a second record of the same passage, by anchor or by id",
    run(store) {
      const stored = expectOk(store.storePage(pageFixture()), "storePage");
      const documentId = stored.document.id;

      expectErr(
        store.appendEvidence(documentId, FIRST),
        "E_STORE_CONFLICT",
        "the same passage, written again",
      );
      expectErr(
        store.appendEvidence(documentId, { ...FIRST, id: "ev_10" }),
        "E_STORE_CONFLICT",
        "the same anchor under another id",
      );
      const renamed = expectErr(
        store.appendEvidence(documentId, passageFixture(SUB_QUOTE, "ev_01")),
        "E_STORE_CONFLICT",
        "an id that already names another passage",
      );
      assert.equal(renamed.code, "E_STORE_CONFLICT", "the id is not a second name for a new passage");

      expectSameStoredPassages(expectOk(store.listEvidence(documentId), "listEvidence"), "nothing was added");
    },
  },
  {
    name: "appends a passage at a new offset and reads it back with the document's facts",
    run(store) {
      const stored = expectOk(store.storePage(pageFixture()), "storePage");
      const appended = expectOk(
        store.appendEvidence(stored.document.id, passageFixture(SUB_QUOTE, "ev_04")),
        "appendEvidence",
      );

      assert.equal(appended.offset, offsetOf(SUB_QUOTE), "the new passage keeps its offset");
      assert.equal(appended.url, DOC_URL, "the URL is the document's");
      assert.equal(appended.fetchedAt, AT, "the fetch time is the document's");
      assert.equal(appended.publishedAt, null, "no publication time was stated");

      const read = expectOk(store.getEvidence("ev_04"), "getEvidence");
      assert.deepEqual(read, appended, "the passage reads back as it was stored");
      assert.equal(read.contentHash, stored.evidence[0]?.contentHash, "same text, same content hash");

      const all = expectOk(store.listEvidence(stored.document.id), "listEvidence");
      assert.deepEqual(
        all.map((passage) => passage.id),
        ["ev_01", "ev_04", "ev_02", "ev_03"],
        "the reading order is the text order, not the write order",
      );
    },
  },
  {
    name: "reports an unknown document and an unknown passage instead of inventing one",
    run(store) {
      expectErr(store.getDocument("doc_000000000000"), "E_STORE_NOT_FOUND", "getDocument");
      expectErr(store.listEvidence("doc_000000000000"), "E_STORE_NOT_FOUND", "listEvidence");
      expectErr(
        store.appendEvidence("doc_000000000000", FIRST),
        "E_STORE_NOT_FOUND",
        "appendEvidence to a document that is not stored",
      );
      expectErr(store.getEvidence("ev_01"), "E_STORE_NOT_FOUND", "getEvidence");
      assert.equal(expectOk(store.findDocumentByUrl(DOC_URL), "findDocumentByUrl"), null, "nothing was invented");
    },
  },
  {
    name: "refuses a page with no text, no html hash, or a bad byte count",
    run(store) {
      const badPage: readonly [string, PageIngest, string][] = [
        ["no text", pageFixture({ text: "", evidence: [] }), "empty_text"],
        ["no html hash", pageFixture({ htmlHash: "", evidence: [] }), "missing_html_hash"],
        ["negative bytes", pageFixture({ bytes: -1, evidence: [] }), "bad_byte_count"],
      ];

      for (const [what, page, reason] of badPage) {
        const error = expectErr(store.storePage(page), "E_INPUT_INVALID_VALUE", what);
        assert.equal(error.details?.["reason"], reason, `${what}: the refusal says why`);
      }

      assert.equal(expectOk(store.findDocumentByUrl(DOC_URL), "findDocumentByUrl"), null, "no page was stored");
    },
  },
  {
    name: "keeps two pages apart, and answers for a URL it never stored",
    run(store) {
      const first = expectOk(store.storePage(pageFixture()), "page one");
      const second = expectOk(
        store.storePage({
          url: "https://example.org/other",
          text: "A different page, about something else entirely.",
          htmlHash: "sha256:112233",
          bytes: 128,
          fetchedAt: AT + 5,
          evidence: [],
        }),
        "page two",
      );

      assert.notEqual(second.document.id, first.document.id, "two URLs, two documents");
      expectSameStoredPassages(expectOk(store.listEvidence(first.document.id), "page one's passages"), "page one");
      assert.deepEqual(expectOk(store.listEvidence(second.document.id), "page two's passages"), [], "page two has none");
      assert.equal(expectOk(store.findDocumentByUrl("https://example.org/other/"), "second URL")?.id, second.document.id, "found by URL");
      assert.equal(expectOk(store.findDocumentByUrl("https://example.net/never"), "never fetched"), null, "unknown stays unknown");
    },
  },
  {
    name: "hands out frozen documents and passages",
    run(store) {
      const stored = expectOk(store.storePage(pageFixture()), "storePage");
      const document = expectOk(store.getDocument(stored.document.id), "getDocument");
      const passages = expectOk(store.listEvidence(stored.document.id), "listEvidence");
      const first = passages[0];
      assert.ok(first !== undefined, "the first passage exists");

      assert.ok(Object.isFrozen(document), "the document is frozen");
      assert.ok(Object.isFrozen(passages), "the array is frozen");
      assert.ok(Object.isFrozen(first), "the passage is frozen");
      assert.throws(() => {
        (first as unknown as { offset: number }).offset = 99;
      }, TypeError);

      assert.equal(expectOk(store.listEvidence(stored.document.id), "listEvidence")[0]?.offset, 0, "the store still says 0");
    },
  },
  {
    name: "exposes no way to delete or rewrite what it stored",
    run(store) {
      const surface = store as unknown as Record<string, unknown>;
      for (const forbidden of ["deleteDocument", "deleteEvidence", "updateDocument", "updateEvidence", "truncate", "clear", "reset"]) {
        assert.equal(typeof surface[forbidden], "undefined", `${forbidden} must not exist on the port`);
      }
    },
  },
  {
    name: "commits a transaction that succeeds and rolls back one that fails or throws",
    run(store) {
      const stored = expectOk(store.storePage(pageFixture({ evidence: [FIRST] })), "storePage");
      const documentId = stored.document.id;

      const committed = expectOk(
        store.transaction(() => store.appendEvidence(documentId, SECOND)),
        "a successful transaction",
      );
      assert.equal(committed.id, "ev_02", "the value travels through");

      expectErr(
        store.transaction(() => {
          expectOk(store.appendEvidence(documentId, THIRD), "append inside");
          return { ok: false, error: { code: "E_BUDGET_EXCEEDED" } } as unknown as Result<never, AppError>;
        }),
        "E_BUDGET_EXCEEDED",
        "a transaction whose work reports an error",
      );

      expectErr(
        store.transaction(() => {
          expectOk(store.appendEvidence(documentId, THIRD), "append inside");
          throw new Error("boom");
        }),
        "E_INTERNAL",
        "a transaction whose work throws",
      );

      assert.deepEqual(
        expectOk(store.listEvidence(documentId), "listEvidence").map((passage) => passage.id),
        ["ev_01", "ev_02"],
        "only the committed write survived",
      );
      expectOk(store.appendEvidence(documentId, THIRD), "the store still accepts writes");
    },
  },
];

/** Wires the suite into a vitest file for one adapter; `factory` must return a fresh store. */
export function describeEvidenceStoreContract(label: string, factory: () => EvidenceStore): void {
  describe(`EvidenceStore contract (${label})`, () => {
    for (const contractCase of EVIDENCE_STORE_CONTRACT_CASES) {
      it(contractCase.name, async () => {
        await contractCase.run(factory());
      });
    }
  });
}
