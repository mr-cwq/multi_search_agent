import { describeEvent } from "@msa/core/browser";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { RunDetail } from "../src/views/RunDetail";
import { clientAnswering, clientUnreachable } from "./support/fake-client";
import { quietSource } from "./support/fake-source";

/**
 * One run, read the way a person reads it: the line for each event, the bar for each
 * step, the block for each failure.
 *
 * Every fixture is a response body that goes through the real client and the real
 * schemas, so a page that could not read what the route sends fails here. The timeline
 * assertions compare against `describeEvent` itself rather than against a string copied
 * into this file — the page's promise is that it prints what the CLI prints, and a copy
 * would only prove the copy.
 */

afterEach(() => {
  cleanup();
});

const RUN = {
  id: "run_01",
  question: "how does sqlite fts5 rank a match",
  status: "succeeded",
  createdAt: 1_766_400_000_000,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

function step(id: string, startAt: number): unknown {
  return {
    id,
    runId: RUN.id,
    kind: "retrieve",
    inputHash: "sha256:abc",
    status: "succeeded",
    attempts: 1,
    createdAt: startAt,
  };
}

const PLAN = step("plan-r1", 1_766_400_000_000);
const RETRIEVE = step("retrieve-r1", 1_766_400_001_000);

/** `plan` starts and ends; `retrieve` only starts, so it has no duration to draw. */
const EVENTS = [
  { eventId: "e1", at: 1_766_400_000_000, runId: RUN.id, seq: 1, payload: { type: "run.created", run: RUN } },
  { eventId: "e2", at: 1_766_400_000_000, runId: RUN.id, seq: 2, payload: { type: "step.created", step: PLAN } },
  {
    eventId: "e3",
    at: 1_766_400_000_500,
    runId: RUN.id,
    seq: 3,
    payload: { type: "run.status", status: "running" },
  },
  {
    eventId: "e4",
    at: 1_766_400_001_000,
    runId: RUN.id,
    seq: 4,
    payload: { type: "step.status", stepId: "plan-r1", status: "running", attempts: 1 },
  },
  {
    eventId: "e5",
    at: 1_766_400_001_850,
    runId: RUN.id,
    seq: 5,
    payload: { type: "step.ended", stepId: "plan-r1", outcome: "succeeded", attempts: 1 },
  },
  { eventId: "e6", at: 1_766_400_001_000, runId: RUN.id, seq: 6, payload: { type: "step.created", step: RETRIEVE } },
  {
    eventId: "e7",
    at: 1_766_400_002_000,
    runId: RUN.id,
    seq: 7,
    payload: { type: "step.status", stepId: "retrieve-r1", status: "running", attempts: 1 },
  },
];

const FAILED_RUN = { ...RUN, status: "failed" };

/** The projection says the step failed, and the log says which code it ended with. */
const PLAN_FAILED = { ...(PLAN as Record<string, unknown>), status: "failed" };

const FAILED_EVENTS = [
  { eventId: "e1", at: 1_766_400_000_000, runId: RUN.id, seq: 1, payload: { type: "run.created", run: FAILED_RUN } },
  { eventId: "e2", at: 1_766_400_000_000, runId: RUN.id, seq: 2, payload: { type: "step.created", step: PLAN_FAILED } },
  {
    eventId: "e3",
    at: 1_766_400_001_000,
    runId: RUN.id,
    seq: 3,
    payload: { type: "step.status", stepId: "plan-r1", status: "running", attempts: 1 },
  },
  {
    eventId: "e4",
    at: 1_766_400_001_400,
    runId: RUN.id,
    seq: 4,
    payload: {
      type: "step.ended",
      stepId: "plan-r1",
      outcome: "failed",
      attempts: 1,
      code: "E_LLM_TIMEOUT",
      detail: "the model did not answer in 30000ms",
    },
  },
  {
    eventId: "e5",
    at: 1_766_400_002_000,
    runId: RUN.id,
    seq: 5,
    payload: { type: "run.status", status: "failed" },
  },
];

function bodyOf(run: unknown, steps: readonly unknown[], events: readonly unknown[]): unknown {
  const last = events.at(-1) as { seq?: number } | undefined;

  return { run, steps, lastSeq: last?.seq ?? 0, events };
}

describe("the run detail page", () => {
  it("prints the timeline as exactly what `describeEvent` prints, line for line", async () => {
    render(
      <RunDetail open={quietSource}
        id={RUN.id}
        client={clientAnswering(bodyOf(RUN, [PLAN, RETRIEVE], EVENTS))}
      />,
    );

    const timeline = await screen.findByRole("list", { name: "日志" });
    const lines = within(timeline).getAllByRole("listitem");

    // The reference is the function, not a fixture: same events, same order, same words.
    expect(lines.map((line) => line.textContent)).toEqual(
      (EVENTS as unknown as Parameters<typeof describeEvent>[0][]).map(describeEvent),
    );
  });

  it("draws a bar for a step that ended, and says `无时长` for one that did not", async () => {
    // A step with no `step.ended` has no duration. Drawing it as a zero-width bar would
    // be a measurement nobody took, so the cell says so and stays empty.
    const { container } = render(
      <RunDetail open={quietSource} id={RUN.id} client={clientAnswering(bodyOf(RUN, [PLAN, RETRIEVE], EVENTS))} />,
    );

    await screen.findByText("850 ms");

    const plan = container.querySelector('tr[data-step-id="plan-r1"] td[data-ms="850"]');
    const retrieve = container.querySelector('tr[data-step-id="retrieve-r1"] td[data-ms=""]');

    expect(plan?.querySelector("span[style]")).not.toBeNull();
    expect(retrieve?.textContent).toBe("无时长");
    expect(retrieve?.querySelector("span[style]")).toBeNull();
  });

  it("shows the failures block with the code each failure ended with", async () => {
    render(<RunDetail open={quietSource} id={RUN.id} client={clientAnswering(bodyOf(FAILED_RUN, [PLAN_FAILED], FAILED_EVENTS))} />);

    const block = (await screen.findByText("失败 1 处")).closest("section");
    expect(block).not.toBeNull();

    const failure = within(block as HTMLElement).getByText("E_LLM_TIMEOUT");
    expect(failure.tagName).toBe("CODE");
    // The detail is the log's own words: this page does not mask what the CLI prints.
    expect((block as HTMLElement).textContent).toContain("the model did not answer in 30000ms");
  });

  it("says `没有这一条` for an id the store does not have, not an internal error", async () => {
    render(
      <RunDetail open={quietSource}
        id="run_missing"
        client={clientAnswering({ code: "E_STORE_NOT_FOUND", message: "no run run_missing" }, 404)}
      />,
    );

    expect(await screen.findByText("没有这一条。")).toBeDefined();
    expect(screen.getByText("run_missing")).toBeDefined();
    // And it is not the failure notice: a missing run is an answer, not a fault.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still says something for a run that only has its creation event", async () => {
    const created = EVENTS.slice(0, 1);

    render(<RunDetail open={quietSource} id={RUN.id} client={clientAnswering(bodyOf(RUN, [], created))} />);

    expect(await screen.findByText(RUN.question)).toBeDefined();
    expect(screen.getByText("这一条 run 还没有任何步骤。")).toBeDefined();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("tells an unreachable API apart from a missing run", async () => {
    render(<RunDetail open={quietSource} id={RUN.id} client={clientUnreachable()} />);

    expect((await screen.findByRole("alert")).textContent).toContain("连不上这台机器的 API");
  });
});
