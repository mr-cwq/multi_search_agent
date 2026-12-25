import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { App } from "../src/App";
import { clientAnswering } from "./support/fake-client";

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

    render(<App client={clientAnswering({ runs: [] })} />);

    expect(await screen.findByText("run_42")).toBeDefined();
    // The list is not what answered: the detail page is.
    expect(screen.queryByRole("heading", { name: "跑过什么" })).toBeNull();
    expect(screen.getByRole("link", { name: "回到列表" }).getAttribute("href")).toBe("/ui/");
  });

  it("says so, rather than guessing, when the address is not one of its pages", () => {
    window.history.replaceState(null, "", "/ui/nope");

    render(<App client={clientAnswering({ runs: [] })} />);

    expect(screen.getByRole("alert").textContent).toContain("没有这一页");
  });
});
