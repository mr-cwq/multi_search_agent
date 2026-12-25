import type { RunStatus } from "@msa/core/browser";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { RunsIndex } from "../src/views/RunsIndex";
import { clientAnswering, clientUnreachable } from "./support/fake-client";

/**
 * The index, against the shapes a real API sends.
 *
 * Every render goes through the actual client and its schemas — the fixture is a
 * response body, not a hand-built component prop — so a change to `RunSnapshotSchema`
 * that this page cannot read turns up here rather than as a blank table.
 */

afterEach(() => {
  cleanup();
});

interface RunFixture {
  readonly id: string;
  readonly question?: string;
  readonly status?: RunStatus;
  readonly createdAt: number;
  readonly steps?: number;
}

function snapshotOf({ id, question, status, createdAt, steps = 0 }: RunFixture): unknown {
  return {
    run: {
      id,
      question: question ?? "how does fts5 rank a match",
      status: status ?? "succeeded",
      createdAt,
      constraints: { maxRounds: 2, budgetUsd: 0.3 },
    },
    steps: Array.from({ length: steps }, (_unused, index) => ({
      id: `${id}_step_${String(index + 1)}`,
      runId: id,
      kind: "retrieve",
      inputHash: "sha256:abc",
      status: "succeeded",
      attempts: 1,
      createdAt,
    })),
    metricsReported: false,
    lastSeq: 1,
  };
}

const ONE_RUN = {
  runs: [
    snapshotOf({
      id: "run_01",
      question: "how does sqlite fts5 rank a match",
      status: "failed",
      createdAt: 1766400000000,
      steps: 3,
    }),
  ],
};

describe("an empty library", () => {
  it("says how to make the first run instead of showing nothing", async () => {
    render(<RunsIndex client={clientAnswering({ runs: [] })} />);

    const heading = await screen.findByRole("heading", { name: "这台机器上还没有一条 run" });
    const section = heading.closest("section");
    const text = section?.textContent ?? "";

    // Two lines, in the order that works: the database is what nothing else creates.
    expect(text).toContain("pnpm msa db migrate");
    expect(text).toContain("pnpm msa run start --question");

    // And no table pretending the library has rows.
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("a library with a run in it", () => {
  it("shows status, question, creation time and step count — four columns", async () => {
    render(<RunsIndex client={clientAnswering(ONE_RUN)} />);

    const row = await screen.findByRole<HTMLElement>("row", { name: /how does sqlite fts5/u });
    const cells = within(row).getAllByRole("cell");

    expect(cells).toHaveLength(4);
    expect(cells[0]?.textContent).toBe("失败");
    expect(cells[1]?.textContent).toBe("how does sqlite fts5 rank a match");
    expect(cells[2]?.textContent).toBe("2025-12-22 10:40:00");
    expect(cells[3]?.textContent).toBe("3");
  });

  it("points the question at the run's own address, so it can be copied", async () => {
    render(<RunsIndex client={clientAnswering(ONE_RUN)} />);

    const link = await screen.findByRole("link", { name: "how does sqlite fts5 rank a match" });

    expect(link.getAttribute("href")).toBe("/ui/runs/run_01");
  });

  it("puts the newest run first even when the server answered oldest first", async () => {
    render(
      <RunsIndex
        client={clientAnswering({
          runs: [
            snapshotOf({ id: "run_old", question: "the older one", createdAt: 1766400000000 }),
            snapshotOf({ id: "run_new", question: "the newer one", createdAt: 1766500000000 }),
          ],
        })}
      />,
    );

    await screen.findByRole("link", { name: "the newer one" });

    const rows = within(screen.getByRole("table")).getAllByRole("row");
    // Row 0 is the header; the first body row must be the newer run.
    expect(rows[1]?.textContent).toContain("the newer one");
    expect(rows[2]?.textContent).toContain("the older one");
  });

  it("shows no cost and no duration anywhere", async () => {
    render(<RunsIndex client={clientAnswering(ONE_RUN)} />);

    const table = await screen.findByRole("table");
    const text = table.textContent ?? "";

    expect(text).not.toMatch(/[$¥]/u);
    expect(text).not.toMatch(/\bms\b|毫秒|耗时|成本|美元/u);
  });
});

describe("a list request that failed", () => {
  it("is an error, not an empty library", async () => {
    render(<RunsIndex client={clientUnreachable()} />);

    const alert = await screen.findByRole("alert");

    expect(alert.getAttribute("data-kind")).toBe("unreachable");
    expect(alert.textContent).toContain("连不上这台机器的 API");
    expect(screen.queryByText("这台机器上还没有一条 run")).toBeNull();
  });

  it("keeps the code and its class when the server refused with one", async () => {
    render(
      <RunsIndex
        client={clientAnswering({ code: "E_INTERNAL", message: "cannot read the log" }, 500)}
      />,
    );

    const alert = await screen.findByRole("alert");

    expect(alert.getAttribute("data-kind")).toBe("refused");
    expect(alert.textContent).toContain("E_INTERNAL");
    expect(alert.textContent).toContain("服务端内部出错了");
    expect(alert.textContent).toContain("cannot read the log");
  });

  it("calls a 200 it cannot read a contract failure, and says which field", async () => {
    render(<RunsIndex client={clientAnswering({ runs: "not an array" })} />);

    const alert = await screen.findByRole("alert");

    expect(alert.getAttribute("data-kind")).toBe("contract");
    expect(alert.textContent).toContain("不是这一版能读的形状");
    expect(alert.textContent).toContain("runs");
  });
});
