import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { App } from "../src/App";
import { reportDocument } from "./report-fixture";
import { clientRouting } from "./support/fake-client";
import { quietSource } from "./support/fake-source";

/**
 * The page, for a reader who is not looking at it.
 *
 * No a11y linter is installed (ADR-0025 declined to add one, and an allowlist that
 * has to stay right forever is the kind of thing this stage avoids), so the properties
 * that can be asserted about a DOM are asserted here instead: every control has a name
 * a screen reader can say, headings nest without skipping a level, nothing is
 * reachable out of order by `tabindex`, and the citation panel's `aria-controls`
 * names an element that exists.
 *
 * Each case walks the four pages, because a promise that holds on one page and not on
 * another is a promise about a page, not about the face.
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
  id: "run_01",
  question: "how does sqlite fts5 rank a match",
  status: "succeeded",
  createdAt: 1_766_400_000_000,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

const DETAIL = {
  run: RUN,
  steps: [],
  lastSeq: 1,
  events: [
    { eventId: "e1", at: RUN.createdAt, runId: RUN.id, seq: 1, payload: { type: "run.created", run: RUN } },
  ],
};

const SIGNALS = {
  build: { version: "0.1.0", node: "v26.15.0" },
  families: [{ name: "msa_run_total", type: "counter", help: "Runs by ending status." }],
  counters: [{ family: "msa_run_total", labels: { status: "succeeded" }, value: 2 }],
  histograms: [],
};

const PAGES = [
  ["列表", "/ui/"],
  ["一条 run", "/ui/runs/run_01"],
  ["报告", "/ui/runs/run_01/report"],
  ["指标", "/ui/signals"],
] as const;

const client = clientRouting({
  "/runs": { body: { runs: [RUN] } },
  "/runs/run_01": { body: DETAIL },
  "/runs/run_01/report": { body: reportDocument() },
  "/metrics": { body: SIGNALS },
});

/** Opens a page and waits until whatever it was reading has arrived. */
async function open(pathname: string): Promise<void> {
  window.history.replaceState(null, "", pathname);
  render(<App client={client} open={quietSource} />);

  await waitFor(() => {
    expect(screen.queryAllByText(/正在读/u)).toHaveLength(0);
  });
}

/** What a screen reader would say for a control: its label, or its own text. */
function accessibleName(element: HTMLElement): string {
  return (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
}

describe("names", () => {
  it("gives every button and every link a name, on every page", async () => {
    for (const [label, pathname] of PAGES) {
      await open(pathname);

      const controls = [...screen.queryAllByRole("button"), ...screen.queryAllByRole("link")];

      expect(controls.length, `${label} has controls to name`).toBeGreaterThan(0);

      for (const control of controls) {
        expect(accessibleName(control), `${label}: a control has no name`).not.toBe("");
      }

      cleanup();
    }
  });
});

describe("structure", () => {
  it("nests headings without skipping a level, on every page", async () => {
    for (const [label, pathname] of PAGES) {
      await open(pathname);

      const levels = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((heading) =>
        Number(heading.tagName.slice(1)),
      );

      expect(levels.length, `${label} has headings`).toBeGreaterThan(1);
      expect(levels[0], `${label} opens with an h1`).toBe(1);

      for (const [index, level] of levels.entries()) {
        const previous = levels[index - 1];

        if (previous === undefined) {
          continue;
        }
        expect(level - previous, `${label}: heading ${String(index)} jumps from h${String(previous)}`).toBeLessThanOrEqual(1);
      }

      cleanup();
    }
  });

  it("never puts a positive tabindex on anything, so Tab order stays the reading order", async () => {
    for (const [, pathname] of PAGES) {
      await open(pathname);

      for (const element of document.querySelectorAll("[tabindex]")) {
        expect(Number(element.getAttribute("tabindex"))).toBeLessThanOrEqual(0);
      }

      cleanup();
    }
  });
});

describe("the citation panel", () => {
  it("names the element it opens, and says whether it is open", async () => {
    await open("/ui/runs/run_01/report");

    const badges = await screen.findAllByLabelText("引用 2");
    const badge = badges[0] as HTMLElement;

    expect(badge.getAttribute("aria-expanded")).toBe("false");
    expect(badge.getAttribute("aria-controls")).toBe("citation-panel");

    fireEvent.click(badge);

    expect(badge.getAttribute("aria-expanded")).toBe("true");
    // `aria-controls` pointing at nothing is worse than no `aria-controls` at all.
    expect(document.getElementById("citation-panel")).toBeTruthy();
    expect(screen.getByRole("complementary").getAttribute("aria-label")).toBe("引用 2");
  });
});
