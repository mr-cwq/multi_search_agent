import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { Signals } from "../src/views/Signals";
import { clientAnswering, clientUnreachable } from "./support/fake-client";

/**
 * The family table, against bodies the route actually sends.
 *
 * The rows come from `families` and the counts come from the two sample arrays, so the
 * only thing this page decides is how to lay them out. The two states worth a test are
 * "something reported" and "nothing did": an empty table would look like a page that
 * failed to load rather than like a database with no run in it.
 */

afterEach(() => {
  cleanup();
});

const BUILD = { version: "0.1.0", node: "v26.15.0" };

const WITH_SAMPLES = {
  build: BUILD,
  families: [
    { name: "msa_run_total", type: "counter", help: "Runs by ending status." },
    { name: "msa_run_duration_seconds", type: "histogram", help: "How long a run took." },
  ],
  counters: [{ family: "msa_run_total", labels: { status: "succeeded" }, value: 2 }],
  histograms: [
    {
      family: "msa_run_duration_seconds",
      labels: {},
      bounds: [1, 10],
      bucketCounts: [1, 1],
      sum: 6,
      count: 1,
    },
  ],
};

/** What the route answers on a database that has no run: the process's own family only. */
const NO_SAMPLES = {
  build: BUILD,
  families: [{ name: "msa_build_info", type: "gauge", help: "Build identity." }],
  counters: [],
  histograms: [],
};

describe("the metrics page", () => {
  it("lists the families the server named, with their type and their sample count", async () => {
    render(<Signals client={clientAnswering(WITH_SAMPLES)} />);

    const row = await screen.findByText("msa_run_total");
    const cells = within(row.closest("tr") as HTMLElement).getAllByRole("cell");

    expect(cells.map((cell) => cell.textContent)).toEqual([
      "msa_run_total",
      "counter",
      "Runs by ending status.",
      "1",
    ]);
    expect(screen.getByText("msa_run_duration_seconds")).toBeDefined();
    expect(screen.getByText("2 个家族，2 个样本")).toBeDefined();
  });

  it("hangs a histogram's buckets under its own family, because they are its numbers", async () => {
    const { container } = render(<Signals client={clientAnswering(WITH_SAMPLES)} />);

    await screen.findByText("msa_run_duration_seconds");

    const bucketRow = container.querySelector('tr[data-buckets="msa_run_duration_seconds"]');
    expect(bucketRow?.textContent).toContain("≤ 1s: 1");
    expect(bucketRow?.textContent).toContain("≤ 10s: 1");
    expect(bucketRow?.textContent).toContain("+Inf: 1");
    expect(bucketRow?.textContent).toContain("sum 6");
    expect(bucketRow?.textContent).toContain("count 1");
    // The counter family has no buckets, so no row of them is drawn under it.
    expect(container.querySelector('tr[data-buckets="msa_run_total"]')).toBeNull();
  });

  it("says `还没有 run 报过账` instead of drawing an empty table", async () => {
    render(<Signals client={clientAnswering(NO_SAMPLES)} />);

    expect(await screen.findByText("还没有 run 报过账。")).toBeDefined();
    expect(screen.queryByRole("table")).toBeNull();
    // The build is still worth saying: it is how a reader knows which binary answered.
    expect(screen.getByText(/multi_search_agent 0\.1\.0/)).toBeDefined();
  });

  it("names the JSON address and the scrape address, because they are not this page's", async () => {
    render(<Signals client={clientAnswering(WITH_SAMPLES)} />);

    expect(await screen.findByText("/ui/metrics")).toBeDefined();
    // Said twice on purpose: once beside the build, once in the gauge footnote.
    expect(screen.getAllByText("/metrics").length).toBeGreaterThan(0);
  });

  it("renders a failure rather than a blank page when the API is not there", async () => {
    render(<Signals client={clientUnreachable()} />);

    expect((await screen.findByRole("alert")).textContent).toContain("连不上这台机器的 API");
  });
});
