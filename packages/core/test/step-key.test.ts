import { describe, expect, it } from "vitest";

import { ok } from "../src/domain/result.js";
import { passStepIdOf } from "../src/domain/step-key.js";

/**
 * How a second pass at the report is named. The first draft keeps the plain step
 * id it has always had; a revision is named after the round it covers, because
 * what changed between the two drafts is which body of evidence was read.
 */

describe("naming a pass at the report", () => {
  it("leaves the first pass its plain name and names a revision after its round", () => {
    expect(passStepIdOf("synthesize", 4, 1)).toEqual(ok("synthesize"));
    expect(passStepIdOf("support-gate", 4, 1)).toEqual(ok("support-gate"));
    expect(passStepIdOf("synthesize", 4, 2)).toEqual(ok("synthesize-r4"));
    expect(passStepIdOf("support-gate", 4, 2)).toEqual(ok("support-gate-r4"));
  });

  it("refuses a pass that is not a whole number from one", () => {
    for (const pass of [0, -1, 1.5, Number.NaN]) {
      const named = passStepIdOf("synthesize", 2, pass);

      expect(named.ok).toBe(false);
      if (!named.ok) {
        expect(named.error.code).toBe("E_INPUT_INVALID_VALUE");
      }
    }
  });
});
