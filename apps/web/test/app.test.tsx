import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { App } from "../src/App";
import { clientAnswering } from "./support/fake-client";
import { quietSource } from "./support/fake-source";

/**
 * The shell, and the one promise the list makes about addresses: a link to a run can
 * be opened cold.
 *
 * Each test sets the address it is about, because the app answers for `/ui/*` and a
 * document parked at `/` is, correctly, "no such page".
 */

const ORIGINAL_PATH = window.location.pathname;

beforeEach(() => {
  window.history.replaceState(null, "", "/ui/");
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", ORIGINAL_PATH);
});

const RUN = {
  id: "run_42",
  question: "how does sqlite fts5 rank a match",
  status: "running",
  createdAt: 1_766_400_000_000,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

/** One run, one event: enough for the detail page to be a page rather than an error. */
const DETAIL = {
  run: RUN,
  steps: [],
  lastSeq: 1,
  events: [
    { eventId: "e1", at: RUN.createdAt, runId: RUN.id, seq: 1, payload: { type: "run.created", run: RUN } },
  ],
};

describe("the read surface", () => {
  it("opens on a page that says what it is", async () => {
    render(<App client={clientAnswering({ runs: [] })} />);

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("读面");
    expect(screen.getByText("multi_search_agent")).toBeDefined();
    // And the list found nothing, so it offers the command rather than a blank page.
    await screen.findByRole("heading", { name: "这台机器上还没有一条 run" });
  });

  it("answers a pasted /ui/runs/<id> without anyone having clicked through", async () => {
    window.history.replaceState(null, "", "/ui/runs/run_42");

    render(<App client={clientAnswering(DETAIL)} open={quietSource} />);

    expect(await screen.findByText(RUN.question)).toBeDefined();
    // The list is not what answered: the detail page is.
    expect(screen.queryByRole("heading", { name: "跑过什么" })).toBeNull();
    expect(screen.getByRole("link", { name: "回到列表" }).getAttribute("href")).toBe("/ui/");
  });

  it("reaches the metrics page from the nav, and the nav says where it is", () => {
    render(<App client={clientAnswering({ runs: [] })} />);

    expect(screen.getByRole("link", { name: "指标" }).getAttribute("href")).toBe("/ui/signals");
  });

  it("says so, rather than guessing, when the address is not one of its pages", () => {
    window.history.replaceState(null, "", "/ui/nope");

    render(<App client={clientAnswering({ runs: [] })} />);

    expect(screen.getByRole("alert").textContent).toContain("没有这一页");
  });
});
