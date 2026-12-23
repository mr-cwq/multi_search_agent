import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { CORROBORATION, corroborationOf } from "../src/domain/corroboration.js";

/**
 * The breadth rule, as a decision: enough passages, from enough pages. The case
 * that matters most is the one a lazy run produces by accident — eight quotes,
 * all from the page that happened to rank first.
 */

function pages(count: number): readonly { readonly documentId: string }[] {
  return Array.from({ length: count }, (_, index) => ({ documentId: `doc_${String(index)}` }));
}

describe("how much reading is enough", () => {
  it("is eight passages over three pages by default", () => {
    assert.deepEqual(CORROBORATION, { minEvidence: 8, minDocuments: 3 });
  });

  it("is not met by eight passages carved out of a single page", () => {
    const verdict = corroborationOf(Array.from({ length: 8 }, () => ({ documentId: "doc_0" })));

    assert.equal(verdict.evidence, 8);
    assert.equal(verdict.documents, 1);
    assert.equal(verdict.met, false, "one page quoted eight times is a summary, not corroboration");
    assert.equal(verdict.shortEvidence, 0);
    assert.equal(verdict.shortDocuments, 2);
  });

  it("is met by eight passages over three pages", () => {
    const verdict = corroborationOf([
      ...Array.from({ length: 3 }, () => ({ documentId: "doc_a" })),
      ...Array.from({ length: 3 }, () => ({ documentId: "doc_b" })),
      ...Array.from({ length: 2 }, () => ({ documentId: "doc_c" })),
    ]);

    assert.deepEqual(verdict, {
      evidence: 8,
      documents: 3,
      met: true,
      shortEvidence: 0,
      shortDocuments: 0,
    });
  });

  it("keeps counting passages when the spread is already wide enough", () => {
    const verdict = corroborationOf(pages(3).concat([{ documentId: "doc_0" }]));

    assert.equal(verdict.evidence, 4);
    assert.equal(verdict.documents, 3);
    assert.equal(verdict.met, false);
    assert.equal(verdict.shortEvidence, 4);
    assert.equal(verdict.shortDocuments, 0);
  });

  it("takes a requirement from the caller, so an eval can ask for less", () => {
    const verdict = corroborationOf(pages(2), { minEvidence: 2, minDocuments: 2 });

    assert.equal(verdict.met, true);
  });

  it("is not met by no evidence at all", () => {
    const verdict = corroborationOf([]);

    assert.equal(verdict.met, false);
    assert.equal(verdict.shortEvidence, 8);
    assert.equal(verdict.shortDocuments, 3);
  });
});
