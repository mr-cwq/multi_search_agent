import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ReportView } from "../src/views/ReportView";
import { reportDocument } from "./report-fixture";
import { clientRouting } from "./support/fake-client";

/**
 * The three ways a report page has nothing to draw, and the sentence each owes.
 *
 * The route says `404 E_REPORT_NOT_FOUND` for a run that is still working and for one
 * that failed before publishing — the same code for two different facts — so the
 * page reads the run once and says which. These fixtures answer both routes the way
 * the API does, and assert the words, because "还没有" and "失败" are the difference
 * between waiting and stopping.
 */

afterEach(() => {
  cleanup();
});

const QUESTION = "how does sqlite fts5 rank a match";

function run(status: string, steps: unknown[] = [], events: unknown[] = []): unknown {
  return {
    run: { id: "run_01", question: QUESTION, status, createdAt: 1_766_400_000_000, constraints: { maxRounds: 2, budgetUsd: 0.3 } },
    steps,
    lastSeq: events.length,
    events,
  };
}

const NOT_FOUND = { error: { code: "E_REPORT_NOT_FOUND", message: "run run_01 is still running, so it has no report yet" } };

describe("a run whose report is not there", () => {
  it("says it has no report yet when it is still working, and offers the timeline to watch", async () => {
    render(
      <ReportView
        id="run_01"
        client={clientRouting({
          "/runs/run_01/report": { body: NOT_FOUND, status: 404 },
          "/runs/run_01": { body: run("running") },
        })}
      />,
    );

    await screen.findByText("这一步还没有报告。");

    expect(screen.getByText(/它还在进行中/u)).toBeTruthy();
    expect(screen.getByRole("link", { name: "回到这条 run，看它跑到哪" }).getAttribute("href")).toBe("/ui/runs/run_01");
    // No skeleton: nothing is drawn in the shape of a report that does not exist.
    expect(screen.queryAllByRole("heading", { level: 3 })).toHaveLength(0);
  });

  it("says the step failed with its code when the gate refused to publish, and still draws no skeleton", async () => {
    const failedStep = {
      id: "verify-r1",
      runId: "run_01",
      kind: "support-gate",
      inputHash: "sha256:abc",
      status: "failed",
      attempts: 1,
      createdAt: 1_766_400_000_000,
    };
    const ended = {
      eventId: "e2",
      at: 1_766_400_001_000,
      runId: "run_01",
      seq: 2,
      payload: { type: "step.ended", stepId: "verify-r1", outcome: "failed", code: "E_NO_SUPPORTED_CLAIM", attempts: 1 },
    };

    render(
      <ReportView
        id="run_01"
        client={clientRouting({
          "/runs/run_01/report": { body: NOT_FOUND, status: 404 },
          "/runs/run_01": { body: run("failed", [failedStep], [ended]) },
        })}
      />,
    );

    await screen.findByText("这一步失败：E_NO_SUPPORTED_CLAIM。");

    expect(screen.getByText(/报告闸门不发布一份没有任何断言站得住的报告/u)).toBeTruthy();
    expect(screen.queryAllByRole("heading", { level: 3 })).toHaveLength(0);
    // And nothing claims to be in progress: a refused run is not one still generating.
    expect(document.body.textContent).not.toMatch(/生成|正在跑|还在生成/u);
  });

  it("falls back to the fact it does know when the run itself cannot be read", async () => {
    render(
      <ReportView
        id="run_01"
        client={clientRouting({
          "/runs/run_01/report": { body: NOT_FOUND, status: 404 },
          "/runs/run_01": { body: { error: { code: "E_STORE_NOT_FOUND", message: "no such run" } }, status: 404 },
        })}
      />,
    );

    await screen.findByText("读不出这条 run 的状态，所以不知道它有没有报告。");

    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").getAttribute("data-kind")).toBe("refused");
  });
});

describe("a report that is there and cannot be read", () => {
  it("names the code instead of blaming the browser", async () => {
    render(
      <ReportView
        id="run_01"
        client={clientRouting({
          // A 200 whose body is not the document the schema names.
          "/runs/run_01/report": { body: { ...reportDocument(), sections: "not an array" } },
        })}
      />,
    );

    await screen.findByText("库读不出来（契约不符）。");

    expect(screen.getByRole("alert").getAttribute("data-kind")).toBe("contract");
    expect(screen.getByText(/sections/u)).toBeTruthy();
  });

  it("prints the refusal's own code, or says there is none rather than an empty pair of brackets", async () => {
    render(
      <ReportView
        id="run_01"
        client={clientRouting({
          "/runs/run_01/report": { body: { code: "E_STORE_CONFLICT", message: "the row changed under us" }, status: 409 },
        })}
      />,
    );

    await screen.findByText("库读不出来（E_STORE_CONFLICT）。");
  });
});
