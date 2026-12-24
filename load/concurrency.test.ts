import { describe, expect, it } from "vitest";

import { inspectRun } from "@msa/core";

import { createHarness, startedOk } from "../run/support/harness.js";
import { createOfflineWorld } from "../run/support/offline.js";
import { oneRoundScript } from "../run/support/scripts.js";

/**
 * The load step of `gate:s4`, on its first day.
 *
 * S4's exit is a number: ten runs at once, RSS under 1.5 GB, no leaked handle, no
 * unhandled rejection. This file starts with the property the number depends on —
 * two runs in one process both finish, each on its own store — and S4-10 raises it
 * to ten and starts measuring.
 *
 * Two, not ten, because a skeleton assertion has to stay cheap: the shape being
 * proven here is "concurrency does not require a second process".
 */
function harnessFor(host: string) {
  return createHarness({
    world: createOfflineWorld({ host }),
    maxRounds: 1,
    script: oneRoundScript(),
  });
}

describe("two runs in one process", () => {
  it("both finish, each with its own log and its own report", async () => {
    const first = harnessFor("load.one.test");
    const second = harnessFor("load.two.test");

    const [left, right] = await Promise.all([startedOk(first), startedOk(second)]);

    expect(left.hasReport).toBe(true);
    expect(right.hasReport).toBe(true);

    // Two harnesses share a fixed run id on purpose (the fixture names it), so
    // isolation is not proven by the id: it is proven by each store answering for
    // its own log while both runs were in flight at once.
    const views = [inspectRun(first.runs, first.runId), inspectRun(second.runs, second.runId)];

    for (const view of views) {
      expect(view.ok).toBe(true);
      if (view.ok) {
        expect(view.value.events.length).toBeGreaterThan(0);
        expect(view.value.events.every((event) => event.runId === first.runId)).toBe(true);
      }
    }
  });
});
