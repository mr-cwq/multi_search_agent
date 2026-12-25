import { describe, expect, it } from "vitest";

import {
  CLAIM_KEYS,
  CITATION_KEYS,
  CONTRACTED_EVENT_TYPES,
  EVIDENCE_KEYS,
  MetricsReportSchema,
  RUN_EVENT_TYPES,
  RUN_KEYS,
  RUN_SNAPSHOT_KEYS,
  STEP_KEYS,
  RunEventSchema,
  RunSnapshotSchema,
  parseCitation,
  parseClaim,
  parseEvidence,
  parseRun,
  parseRunEventPayload,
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
  // `retrieve`, because it is one of `STEP_KINDS`: the fixture is named "valid", and a
  // kind the enum does not know would make that name a lie the schema tests never
  // happened to catch.
  kind: "retrieve",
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

const validClaim = { id: "c1", text: "node:sqlite is still marked experimental.", citations: [1] };

const validCitation = {
  n: 1,
  evidenceId: "ev_01",
  documentId: "doc_0123456789ab",
  url: "https://nodejs.org/api/sqlite.html",
  offset: 1204,
  quote: "The node:sqlite module is experimental.",
  reachable: null,
};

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

const endedPayload = {
  type: "step.ended",
  stepId: "step_01",
  outcome: "succeeded",
  attempts: 1,
  usage: { inputTokens: 1200, outputTokens: 300, microUsd: 3550 },
  pricingVersion: "prices-2026-12",
  outputHash: "sha256:0f1e",
};

const retriedPayload = {
  type: "step.retried",
  stepId: "step_01",
  attempt: 2,
  retryClass: "transport",
  delayMs: 500,
  cause: "E_LLM_RATE_LIMIT",
};

const degradedPayload = {
  type: "run.degraded",
  reason: "budget_query_halved",
  atRound: 2,
  detail: "only half the planned queries fit",
};

const heartbeatPayload = { type: "run.heartbeat", at: 1766400000000 };

describe("run event payload contracts", () => {
  it("covers exactly the event types the domain declares, no more and no fewer", () => {
    expect([...CONTRACTED_EVENT_TYPES].sort()).toEqual([...RUN_EVENT_TYPES].sort());
  });

  it("accepts every new payload the log can carry", () => {
    for (const payload of [endedPayload, retriedPayload, degradedPayload, heartbeatPayload]) {
      expect(parseRunEventPayload(payload).ok, String(payload.type)).toBe(true);
    }
  });

  it("rejects a field the log never had, instead of storing it", () => {
    expect(parseRunEventPayload({ ...endedPayload, cost: 3 }).ok).toBe(false);
    expect(parseRunEventPayload({ ...heartbeatPayload, lateness: 12 }).ok).toBe(false);
  });

  it("refuses a micro dollar that is not a whole number, because money is integers", () => {
    const fractional = { ...endedPayload, usage: { inputTokens: 1, outputTokens: 1, microUsd: 0.5 } };

    expect(parseRunEventPayload(fractional).ok).toBe(false);
  });

  it("refuses a retry that is not a second attempt", () => {
    expect(parseRunEventPayload({ ...retriedPayload, attempt: 1 }).ok).toBe(false);
    expect(parseRunEventPayload({ ...retriedPayload, delayMs: -1 }).ok).toBe(false);
  });

  it("refuses a degradation reason that is not on the list", () => {
    expect(parseRunEventPayload({ ...degradedPayload, reason: "felt_slow" }).ok).toBe(false);
  });

  it("refuses an event type this build has never heard of", () => {
    expect(parseRunEventPayload({ type: "run.compacted" }).ok).toBe(false);
  });

  // The shape is the schema's job; what a payload *means* (a failure needs a
  // code, a retry continues a story) is `projectEvent`'s, and testing it here
  // would give the log two judges that could disagree.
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

  it("accepts a published claim and the citation it points at", () => {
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

describe("the run snapshot a browser receives", () => {
  const validSnapshot = {
    run: validRun,
    steps: [validStep],
    metricsReported: false,
    lastSeq: 4,
  };

  it("accepts a run with the steps it has so far", () => {
    const parsed = RunSnapshotSchema.safeParse(validSnapshot);

    expect(parsed.success).toBe(true);
  });

  it("is strict, so a field the projection grows later is a loud mismatch", () => {
    // The list view is the reason this matters: if the projection starts carrying a
    // cost column, the page must say "this is not the shape I can read" rather than
    // quietly render a page that lacks a number the server now sends.
    const parsed = RunSnapshotSchema.safeParse({ ...validSnapshot, costUsd: 0.12 });

    expect(parsed.success).toBe(false);
  });

  it("refuses a snapshot whose run is missing its question", () => {
    const withoutQuestion: Record<string, unknown> = { ...validRun };
    delete withoutQuestion["question"];

    const parsed = RunSnapshotSchema.safeParse({ ...validSnapshot, run: withoutQuestion });

    expect(parsed.success).toBe(false);
  });

  it("names exactly the four fields the shape has", () => {
    expect([...RUN_SNAPSHOT_KEYS].sort()).toEqual(
      ["lastSeq", "metricsReported", "run", "steps"].sort(),
    );
  });
});

describe("the event envelope a browser receives", () => {
  const validEvent = {
    eventId: "ev_a1",
    at: 1766400000000,
    runId: "run_01",
    seq: 3,
    payload: { type: "run.status", status: "running" },
  };

  it("accepts a line of the log with its seq and its clock", () => {
    expect(RunEventSchema.safeParse(validEvent).success).toBe(true);
  });

  it("refuses a line whose payload is unknown, rather than printing an empty row", () => {
    const parsed = RunEventSchema.safeParse({
      ...validEvent,
      payload: { type: "run.teleported", status: "running" },
    });

    expect(parsed.success).toBe(false);
  });

  it("refuses a line with no seq, because the timeline is ordered by it", () => {
    const withoutSeq: Record<string, unknown> = { ...validEvent };
    delete withoutSeq["seq"];

    expect(RunEventSchema.safeParse(withoutSeq).success).toBe(false);
  });
});

describe("the metrics report a browser receives", () => {
  const validReport = {
    build: { version: "0.1.0", node: "v26.15.0" },
    families: [{ name: "msa_source_hit_total", type: "counter", help: "Search hits per source." }],
    counters: [{ family: "msa_source_hit_total", labels: { source: "tavily" }, value: 2 }],
    histograms: [],
  };

  it("accepts the four blocks ADR-0028 fixes", () => {
    expect(MetricsReportSchema.safeParse(validReport).success).toBe(true);
  });

  it("admits `untyped`, because that is a family the text can carry without a # TYPE", () => {
    const untyped = {
      ...validReport,
      families: [{ name: "msa_foreign", type: "untyped", help: "" }],
    };

    expect(MetricsReportSchema.safeParse(untyped).success).toBe(true);
  });

  it("refuses a type the exposition format does not have", () => {
    const wrong = {
      ...validReport,
      families: [{ name: "msa_source_hit_total", type: "summary", help: "" }],
    };

    expect(MetricsReportSchema.safeParse(wrong).success).toBe(false);
  });

  it("is strict, so a second shape of the same family is a loud mismatch", () => {
    expect(MetricsReportSchema.safeParse({ ...validReport, scrapedAt: 1 }).success).toBe(false);
  });
});

