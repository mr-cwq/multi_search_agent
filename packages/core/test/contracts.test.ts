import { describe, expect, it } from "vitest";

import {
  CLAIM_KEYS,
  CITATION_KEYS,
  EVIDENCE_KEYS,
  RUN_KEYS,
  STEP_KEYS,
  parseCitation,
  parseClaim,
  parseEvidence,
  parseRun,
  parseStep,
} from "../src/index.js";

const validRun = {
  id: "run_01",
  question: "What changed in Node 22's sqlite support?",
  status: "queued",
  createdAt: 1766400000000,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

const validStep = {
  id: "step_01",
  runId: "run_01",
  kind: "search",
  inputHash: "sha256:abc",
  status: "pending",
  attempts: 0,
  createdAt: 1766400000000,
};

const validEvidence = {
  id: "ev_01",
  documentId: "doc_0123456789ab",
  url: "https://nodejs.org/api/sqlite.html",
  quote: "The node:sqlite module is experimental.",
  offset: 1204,
  contentHash: "sha256:def",
  publishedAt: 1766400000000,
  fetchedAt: 1766400000000,
};

const validClaim = { id: "cl_01", text: "node:sqlite is still marked experimental." };

const validCitation = { id: "ci_01", claimId: "cl_01", evidenceId: "ev_01" };

type FailureLike = { readonly ok: boolean; readonly error?: unknown };

/** Reads the dotted field path a contract failure reported, without widening it. */
function fieldPath(result: FailureLike): string {
  const { error } = result;
  if (typeof error !== "object" || error === null || !("details" in error)) {
    return "<none>";
  }

  const { details } = error;
  if (typeof details !== "object" || details === null) {
    return "<none>";
  }

  const path: unknown = (details as Record<string, unknown>)["path"];

  return typeof path === "string" ? path : "<none>";
}

describe("run and step contracts", () => {
  it("accepts a well formed run", () => {
    const parsed = parseRun(validRun);

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.question).toBe(validRun.question);
      expect(parsed.value.constraints.maxRounds).toBe(2);
    }
  });

  it("points at the exact field when a run is incomplete", () => {
    const constraints = { budgetUsd: validRun.constraints.budgetUsd };
    const parsed = parseRun({ ...validRun, constraints });

    expect(parsed.ok).toBe(false);
    expect(fieldPath(parsed)).toBe("constraints.maxRounds");
  });

  it("rejects fields the contract does not know about", () => {
    const parsed = parseRun({ ...validRun, graph: "should not be here" });

    expect(parsed.ok).toBe(false);
  });

  it("rejects a wrongly typed field instead of coercing it", () => {
    const parsed = parseRun({ ...validRun, createdAt: "2026-12-22" });

    expect(parsed.ok).toBe(false);
    expect(fieldPath(parsed)).toBe("createdAt");
  });

  it("keeps orchestration concepts out of the step type", () => {
    expect([...STEP_KEYS].sort()).toEqual(
      ["attempts", "createdAt", "id", "inputHash", "kind", "runId", "status"].sort(),
    );
    for (const forbidden of ["node", "edge", "graph", "parent", "children"]) {
      expect(STEP_KEYS, forbidden).not.toContain(forbidden);
    }
    expect(parseStep({ ...validStep, node: "n1" }).ok).toBe(false);
  });

  it("rejects a negative attempt count", () => {
    expect(parseStep({ ...validStep, attempts: -1 }).ok).toBe(false);
  });
});

describe("evidence, claim and citation contracts", () => {
  it("accepts a well formed evidence record with an addressable offset", () => {
    const parsed = parseEvidence(validEvidence);

    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.offset).toBe(1204);
    }
  });

  it("refuses evidence with no quotable text", () => {
    const parsed = parseEvidence({ ...validEvidence, quote: "" });

    expect(parsed.ok).toBe(false);
    expect(fieldPath(parsed)).toBe("quote");
  });

  it("refuses a fractional offset, because citations are resolved by it", () => {
    expect(parseEvidence({ ...validEvidence, offset: 12.5 }).ok).toBe(false);
  });

  it("lets evidence say the source never stated a publication time", () => {
    expect(parseEvidence({ ...validEvidence, publishedAt: null }).ok).toBe(true);
    expect(parseEvidence({ ...validEvidence, publishedAt: -1 }).ok).toBe(false);
  });

  it("refuses evidence that does not say which document it was read from", () => {
    const withoutDocument: Record<string, unknown> = { ...validEvidence };
    delete withoutDocument["documentId"];
    const parsed = parseEvidence(withoutDocument);

    expect(parsed.ok).toBe(false);
    expect(fieldPath(parsed)).toBe("documentId");
  });

  it("accepts a claim and a citation edge between claim and evidence", () => {
    expect(parseClaim(validClaim).ok).toBe(true);
    expect(parseCitation(validCitation).ok).toBe(true);
  });

  it("publishes the key lists the contracts actually enforce", () => {
    expect(RUN_KEYS).toContain("constraints");
    expect(EVIDENCE_KEYS).toContain("offset");
    expect(CLAIM_KEYS).toContain("text");
    expect(CITATION_KEYS).toContain("evidenceId");
  });
});
