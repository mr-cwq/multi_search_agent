import { describe, expect, it } from "vitest";

import { newRunId } from "../src/index.js";

describe("run id", () => {
  it("is readable in a log line and typable into inspect", () => {
    expect(newRunId()).toMatch(/^run_[0-9a-f]{12}$/);
  });

  it("does not repeat itself", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newRunId()));

    expect(ids.size).toBe(200);
  });
});
