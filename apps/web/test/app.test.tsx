import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { App } from "../src/App";

/**
 * The one thing this ticket's page owes: opening `/ui` shows a page with its name
 * on it. Everything the page will say about runs arrives in the tickets after
 * this one, and each of those brings its own assertion — so this test stays about
 * the shell and does not grow into a screen dump.
 */
describe("the read surface", () => {
  it("opens on a page that says what it is", () => {
    render(<App />);

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("读面");
    expect(screen.getByText("multi_search_agent")).toBeDefined();
  });
});
