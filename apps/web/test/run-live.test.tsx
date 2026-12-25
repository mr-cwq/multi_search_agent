import type { RunEvent, RunStatus } from "@msa/core/browser";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { createClient } from "../src/api/client";
import { RunDetail } from "../src/views/RunDetail";
import { fakeSource } from "./support/fake-source";
import { listening } from "./support/live-page";

/**
 * The banner, and the page's promise that it is still listening.
 *
 * Each case is one of the three states a person actually sees, plus the reconnect that
 * follows the third. The stream is a fake source with no socket, so "the page opened a
 * stream" is a counter and "the run finished while I was reading" is one frame — no
 * server, no 3-second retry, no clock.
 */

afterEach(() => {
  cleanup();
});

const ID = "run_01";

const RUN = {
  id: ID,
  question: "how does sqlite fts5 rank a match",
  status: "running" as RunStatus,
  createdAt: 1_766_400_000_000,
  constraints: { maxRounds: 2, budgetUsd: 0.3 },
};

const STEP = {
  id: "plan-r1",
  runId: ID,
  kind: "plan",
  inputHash: "sha256:abc",
  status: "succeeded",
  attempts: 1,
  createdAt: 1_766_400_000_000,
};

function beat(seq: number): RunEvent {
  return { eventId: `evt_${String(seq)}`, at: 1_766_400_000_000 + seq * 1_000, runId: ID, seq, payload: { type: "run.heartbeat", at: seq } };
}

function status(seq: number, state: RunStatus): RunEvent {
  return {
    eventId: `evt_${String(seq)}`,
    at: 1_766_400_000_000 + seq * 1_000,
    runId: ID,
    seq,
    payload: { type: "run.status", status: state },
  };
}

const CREATED: RunEvent = {
  eventId: "evt_1",
  at: 1_766_400_000_000,
  runId: ID,
  seq: 1,
  payload: { type: "run.created", run: RUN },
};

function bodyOf(run: Record<string, unknown>, events: readonly RunEvent[]): unknown {
  return { run, steps: [STEP], lastSeq: events.at(-1)?.seq ?? 0, events };
}

/** A client that answers one body per call, in order, and remembers what was asked. */
function scriptedClient(bodies: readonly unknown[]): { readonly client: ReturnType<typeof createClient>; readonly calls: string[] } {
  const calls: string[] = [];

  const client = createClient({
    fetch: (url) => {
      calls.push(url);

      const index = Math.min(calls.length - 1, bodies.length - 1);

      return Promise.resolve(
        new Response(JSON.stringify(bodies[index]), { status: 200, headers: { "content-type": "application/json" } }),
      );
    },
  });

  return { client, calls };
}

/** A page over a stream this test pushes at. */
function page(
  bodies: readonly unknown[],
  bench: ReturnType<typeof fakeSource>,
): { readonly element: ReactElement; readonly calls: string[]; readonly opens: string[] } {
  const { client, calls } = scriptedClient(bodies);
  const opens: string[] = [];

  return {
    element: (
      <RunDetail
        id={ID}
        client={client}
        open={(url) => {
          opens.push(url);

          return bench.source;
        }}
      />
    ),
    calls,
    opens,
  };
}


function banner(): HTMLElement {
  return screen.getByRole("status");
}

describe("open: the page is listening", () => {
  it("says so, counts what arrived, and grows the timeline without announcing it", async () => {
    const bench = fakeSource();

    render(page([bodyOf(RUN, [CREATED, beat(2)])], bench).element);

    await listening(RUN.question);

    expect(within(banner()).getByText("已收到 0 条")).toBeTruthy();
    expect(banner().getAttribute("aria-live")).toBe("polite");

    // The timeline is the opposite: it changes every frame, so it must not be a live
    // region — a reader would hear each line and never the banner.
    const timeline = screen.getByRole("list", { name: "日志" });
    expect(timeline.getAttribute("aria-live")).toBe("off");

    act(() => {
      bench.frame(beat(3));
    });

    expect(within(banner()).getByText("已收到 1 条")).toBeTruthy();
    expect(screen.getByRole("list", { name: "日志" }).children).toHaveLength(3);
  });
});

describe("gave up: the page stopped listening", () => {
  it("says it stopped, offers a reconnect, and links the raw JSON", async () => {
    const bench = fakeSource();

    render(page([bodyOf(RUN, [CREATED])], bench).element);

    await listening(RUN.question);

    act(() => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        bench.error();
      }
    });

    expect(within(banner()).getByText("已停止重试")).toBeTruthy();
    expect(within(banner()).getByRole("button", { name: "点此重连" })).toBeTruthy();
    expect(within(banner()).getByRole("link", { name: "原始 JSON" }).getAttribute("href")).toBe(`/runs/${ID}`);
  });
});

describe("closed: the run ended", () => {
  it("reports the outcome, and the chip agrees with it", async () => {
    const bench = fakeSource();

    render(page([bodyOf(RUN, [CREATED])], bench).element);

    await listening(RUN.question);

    act(() => {
      bench.frame(status(2, "succeeded"));
    });

    expect(within(banner()).getByText("已结束：成功")).toBeTruthy();
    // The chip reads the log's last word, not the snapshot: a page whose chip still said
    // "进行中" after the outcome arrived would be the one stale thing on screen.
    expect(screen.getByText("成功").getAttribute("data-status")).toBe("succeeded");
  });

  it("gives a degraded run a neutral tone and a failed one the alarm", async () => {
    const degraded = {
      ...RUN,
      status: "degraded",
    };
    const failed = { ...RUN, status: "failed" };

    // Both arrive already over, so no stream is opened at all: the snapshot is the
    // evidence that there is nothing left to follow.
    const first = render(page([bodyOf(degraded, [CREATED, status(2, "degraded")])], fakeSource()).element);
    await listening(RUN.question);

    const degradedTone = banner().getAttribute("data-tone");

    first.unmount();

    render(page([bodyOf(failed, [CREATED, status(2, "failed")])], fakeSource()).element);
    await listening(RUN.question);

    expect(within(banner()).getByText("已结束：失败")).toBeTruthy();
    // A verdict is not a colour: `degraded` chose a concession, so its edge is neutral —
    // neither the "good" of success nor the red of a fault. The assertion is on
    // `data-tone` rather than on `className` because a CSS module's class is a hash: the
    // two banners share `_banner_…` and differ exactly where the CSS differs, in the
    // attribute the rules are written against.
    expect(degradedTone).toBe("idle");
    expect(degradedTone).not.toBe("bad");
    expect(banner().getAttribute("data-tone")).toBe("bad");
    expect(banner().getAttribute("data-kind")).toBe("closed");
  });
});

describe("reconnect", () => {
  it("reads the snapshot again, opens a second stream, and repeats no seq", async () => {
    const bench = fakeSource();
    // The second answer is further along: the run kept going while this page was not
    // listening, which is exactly the case the reconnect exists for.
    const { element, calls, opens } = page(
      [bodyOf(RUN, [CREATED, beat(2)]), bodyOf(RUN, [CREATED, beat(2), beat(3)])],
      bench,
    );

    render(element);

    await listening(RUN.question);

    act(() => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        bench.error();
      }
    });

    expect(within(banner()).getByText("已停止重试")).toBeTruthy();

    act(() => {
      within(banner()).getByRole("button", { name: "点此重连" }).click();
    });

    await screen.findByText("正在追");

    // The old stream was closed when it gave up, so the way back is a new snapshot and a
    // new stream — not the same socket, which the browser has already dropped.
    expect(calls).toEqual(["/runs/run_01", "/runs/run_01"]);
    expect(opens).toEqual(["/runs/run_01/events", "/runs/run_01/events"]);
    // One close, not two: the source that gave up was closed, and the one this reconnect
    // opened is still listening. (The fake is reused here, so this counts closes on it —
    // an `open` per call is what proves the second stream.)
    expect(bench.closes).toHaveLength(1);
    // The banner counts from zero again: the new stream has its own tally, and the old
    // one's five failures are not this session's.
    expect(within(banner()).getByText("已收到 0 条")).toBeTruthy();

    const timeline = screen.getByRole("list", { name: "日志" });
    const seqs = Array.from(timeline.children).map((line) => line.getAttribute("data-seq"));

    // The new snapshot has 1..3 and the old timeline had 1..2, so a page that appended
    // without a cursor would now show 1, 2, 1, 2, 3.
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual(["1", "2", "3"]);
  });
});
