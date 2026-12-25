import { describe, expect, it } from "vitest";

import { exportedEvents, scrubbedLine } from "@msa/core";

import { createHarness, startedOk } from "../run/support/harness.js";
import { createOfflineWorld } from "../run/support/offline.js";
import { oneRoundScript } from "../run/support/scripts.js";

/**
 * `msa export`: the run's log as JSONL, one line per event, seq-dense from 1.
 *
 * The seam is the two functions the CLI is made of — `exportedEvents` picks the
 * rows, `scrubbedLine` writes each one — so a case here is about what an operator
 * gets, not about whether the terminal was told `--out` or stdout.
 */
async function finished(host: string) {
  const harness = createHarness({
    world: createOfflineWorld({ host }),
    maxRounds: 1,
    script: oneRoundScript(),
  });

  await startedOk(harness);

  return harness;
}

describe("exporting a finished run", () => {
  it("gives one parseable JSON object per line, with seq dense from 1", async () => {
    const harness = await finished("inspect.export.order.test");

    const exported = exportedEvents(harness.runs, harness.runId);
    expect(exported.ok).toBe(true);
    if (!exported.ok) {
      return;
    }

    const lines = exported.value.map(scrubbedLine);
    expect(lines.length).toBeGreaterThan(1);

    const seqs = lines.map((line) => (JSON.parse(line) as { seq: number }).seq);
    // Dense and one-based: the first event of a run is seq 1, and nothing skips.
    expect(seqs).toEqual(seqs.map((_unused, index) => index + 1));

    for (const line of lines) {
      // One event, one line: a line that contains a newline is two rows to `jq`.
      expect(line.includes("\n")).toBe(false);
      expect(typeof JSON.parse(line)).toBe("object");
    }
  });

  it("refuses an id nobody created, with the store's own code", async () => {
    const harness = await finished("inspect.export.missing.test");

    const exported = exportedEvents(harness.runs, "run_ffffffffffff");

    expect(exported.ok).toBe(false);
    if (exported.ok) {
      return;
    }

    // The same shape every other read of a missing run has (AC: no new code).
    expect(exported.error.code).toBe("E_STORE_NOT_FOUND");
  });
});

describe("what a line is allowed to carry", () => {
  it("takes the addresses out of a detail, and the key out of a message", () => {
    const line = scrubbedLine({
      seq: 3,
      type: "step.ended",
      payload: {
        detail: "could not read https://example.test/doc/1 or C:\\tmp\\page.html",
        message: "the provider said no to sk-abcdef123456",
      },
    });

    expect(line).not.toContain("example.test");
    expect(line).not.toContain("C:\\tmp");
    expect(line).not.toContain("sk-abcdef123456");
    expect(line).toContain("***");
  });

  it("keeps the sentence around the address, because that is the fact worth keeping", () => {
    const parsed = JSON.parse(
      scrubbedLine({ detail: "robots.txt refused /private/doc" }),
    ) as { detail: string };

    expect(parsed.detail).toContain("robots.txt refused");
  });
});
