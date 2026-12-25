import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { RunEvent, RunStatus } from "@msa/core/browser";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { RunDetail } from "../src/views/RunDetail";
import { clientAnswering } from "./support/fake-client";
import { fakeSource } from "./support/fake-source";
import { listening } from "./support/live-page";

/**
 * Which lines are new, and what that is allowed to cost the reader.
 *
 * Three promises, each with its own kind of evidence:
 *
 * - The mark is on the rows that arrived while the page was open, and not on the ones the
 *   snapshot gave it. That is a DOM assertion.
 * - The animation moves nothing: only `opacity` and `transform`, and a reader who asked
 *   for reduced motion gets a duration of zero. That is a CSS-text assertion, because a
 *   pixel assertion would need a browser and would still not say *which* property moved.
 * - The timeline follows the reader only if the reader is at the bottom. That is a scroll
 *   assertion against a list whose metrics this test owns.
 */

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

const ID = "run_01";

const RUN = {
  id: ID,
  question: "how does sqlite fts5 rank a match",
  status: "running" as RunStatus,
  createdAt: 1_766_400_000_000,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

function beat(seq: number): RunEvent {
  return { eventId: `evt_${String(seq)}`, at: 1_766_400_000_000 + seq * 1_000, runId: ID, seq, payload: { type: "run.heartbeat", at: seq } };
}

const CREATED: RunEvent = {
  eventId: "evt_1",
  at: 1_766_400_000_000,
  runId: ID,
  seq: 1,
  payload: { type: "run.created", run: RUN },
};

const BODY = { run: RUN, steps: [], lastSeq: 2, events: [CREATED, beat(2)] };

function page(bench: ReturnType<typeof fakeSource>): ReturnType<typeof render> {
  return render(<RunDetail id={ID} client={clientAnswering(BODY)} open={() => bench.source} />);
}


/** The timeline, with metrics a happy-dom list does not have. */
function timeline(): HTMLElement {
  const list = screen.getByRole("list", { name: "日志" });

  Object.defineProperty(list, "scrollHeight", { value: 600, configurable: true });
  Object.defineProperty(list, "clientHeight", { value: 200, configurable: true });
  Object.defineProperty(list, "scrollTop", { value: 0, writable: true, configurable: true });

  return list;
}

describe("which rows are fresh", () => {
  it("marks the frame that arrived, and not the lines the snapshot had", async () => {
    const bench = fakeSource();

    page(bench);
    await listening(RUN.question);

    const before = screen.getByRole("list", { name: "日志" });
    expect(before.querySelectorAll("[data-fresh]")).toHaveLength(0);

    act(() => {
      bench.frame(beat(3));
    });

    const fresh = screen.getByRole("list", { name: "日志" }).querySelectorAll("[data-fresh]");

    // One row, the new one: a mark on the whole list would say "all of this is new",
    // which is the one thing the snapshot's lines are not.
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.getAttribute("data-seq")).toBe("3");
  });

  it("takes the mark off once the animation is over", async () => {
    const bench = fakeSource();

    page(bench);
    await listening(RUN.question);

    act(() => {
      bench.frame(beat(3));
    });

    const row = screen.getByRole("list", { name: "日志" }).querySelector('[data-seq="3"]');

    fireEvent.animationEnd(row as HTMLElement);

    expect(row?.hasAttribute("data-fresh")).toBe(false);
  });
});

describe("what the animation is allowed to touch", () => {
  /** The stylesheet, found from wherever the runner started. */
  const cssPath = [join("apps", "web", "src", "views", "RunDetail.module.css"), join("src", "views", "RunDetail.module.css")]
    .map((candidate) => resolve(process.cwd(), candidate))
    .find((candidate) => existsSync(candidate));

  const css = cssPath === undefined ? "" : readFileSync(cssPath, "utf8");

  it("animates opacity and transform only, so no line moves another line", () => {
    const keyframes = /@keyframes fresh-in \{([\s\S]*?)\n\}/u.exec(css)?.[1] ?? "";

    expect(keyframes).toContain("opacity");
    expect(keyframes).toContain("transform");
    // A height, margin, or padding in the keyframes would reflow the list on every frame.
    expect(keyframes).not.toMatch(/height|margin|padding|top:|left:/u);
  });

  it("turns the duration to zero for a reader who asked for no motion", () => {
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/u.exec(css)?.[1] ?? "";

    expect(reduced).toContain('data-fresh="true"');
    expect(reduced).toContain("animation-duration: 0ms");
  });
});

describe("where the timeline scrolls", () => {
  it("follows a reader who is already at the bottom", async () => {
    const bench = fakeSource();

    page(bench);
    await listening(RUN.question);

    const list = timeline();

    // 600 tall, 200 visible, parked at 400: the end.
    list.scrollTop = 400;
    fireEvent.scroll(list);

    act(() => {
      bench.frame(beat(3));
    });

    expect(list.scrollTop).toBe(600);
  });

  it("does not steal the scroll from a reader who is not at the bottom", async () => {
    const bench = fakeSource();

    page(bench);
    await listening(RUN.question);

    const list = timeline();

    list.scrollTop = 100;
    fireEvent.scroll(list);

    act(() => {
      bench.frame(beat(3));
    });

    expect(list.scrollTop).toBe(100);
  });
});
