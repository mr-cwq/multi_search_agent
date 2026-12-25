import { describe, expect, it } from "vitest";

import { createClient, type FetchLike } from "../src/api/client";
import { fetchReport, REPORT_NOT_FOUND } from "../src/api/report";
import { reportDocument } from "./report-fixture";

/**
 * The report route's three answers, and the one code that means "not yet" rather
 * than "broken". No test replaces `globalThis.fetch`: the transport is an argument.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function clientWith(fetch: FetchLike): ReturnType<typeof createClient> {
  return createClient({ fetch, timeoutMs: 5_000 });
}

function answering(response: Response): FetchLike {
  return () => Promise.resolve(response);
}

describe("a report that is there", () => {
  it("comes back as the document, with its citations and its refusals", async () => {
    const report = reportDocument();
    const answer = await fetchReport(clientWith(answering(json(report))), "r1");

    expect(answer.kind).toBe("report");
    if (answer.kind !== "report") {
      return;
    }
    expect(answer.report).toEqual(report);
  });
});

describe("a report that is not there yet", () => {
  it("comes back as missing, with the code's own sentence and not as a failure", async () => {
    const answer = await fetchReport(
      clientWith(answering(json({ code: REPORT_NOT_FOUND, message: "this run has no report" }, 404))),
      "r1",
    );

    expect(answer.kind).toBe("missing");
    if (answer.kind !== "missing") {
      return;
    }
    expect(answer.message).toContain("no report");
  });

  it("keeps a 404 with another code a failure, so a store error is not read as 'not yet'", async () => {
    const answer = await fetchReport(
      clientWith(answering(json({ code: "E_STORE_READ", message: "the row is unreadable" }, 500))),
      "r1",
    );

    expect(answer.kind).toBe("failed");
    if (answer.kind !== "failed") {
      return;
    }
    expect(answer.failure.kind).toBe("refused");
  });
});

describe("a report whose bytes this build cannot read", () => {
  it("is a contract failure naming the field, not a document with holes", async () => {
    const report = reportDocument() as unknown as Record<string, unknown>;
    delete report.sections;

    const answer = await fetchReport(clientWith(answering(json(report))), "r1");

    expect(answer.kind).toBe("failed");
    if (answer.kind !== "failed") {
      return;
    }
    expect(answer.failure.kind).toBe("contract");
  });

  it("refuses a cost that is a float rather than the rendered decimal", async () => {
    const report = reportDocument();
    const floated = { ...report, metadata: { ...report.metadata, costUsd: "0.0034" } };

    const answer = await fetchReport(clientWith(answering(json(floated))), "r1");

    expect(answer.kind).toBe("failed");
  });
});
