import { describe, expect, it } from "vitest";

import { canonicalJson } from "../src/domain/canonical-json.js";

function text(value: unknown): string {
  const outcome = canonicalJson(value);

  if (!outcome.ok) {
    throw new Error(`expected canonical text, got ${outcome.error.code}`);
  }

  return outcome.value;
}

describe("canonical JSON", () => {
  it("writes an object's keys in sorted order, whatever order they arrived in", () => {
    expect(text({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(text({ a: 2, b: 1 })).toBe('{"a":2,"b":1}');
  });

  it("sorts nested keys and keeps array order", () => {
    expect(text([{ z: 1, y: 2 }, 3, "q"])).toBe('[{"y":2,"z":1},3,"q"]');
  });

  it("keeps non-ASCII text as text rather than escaping it", () => {
    expect(text({ "é": "中文" })).toBe('{"é":"中文"}');
  });

  it("writes scalars the way JSON does", () => {
    expect(text(null)).toBe("null");
    expect(text(true)).toBe("true");
    expect(text(0)).toBe("0");
    expect(text(-1.5)).toBe("-1.5");
    expect(text("")).toBe('""');
  });

  it("refuses values JSON cannot carry, rather than writing a different value", () => {
    // Each of these would be silently rewritten by `JSON.stringify`: a key would
    // vanish, NaN would become null. A digest over the rewritten form would be a
    // digest of something that was never stored.
    for (const unserialisable of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, 10n]) {
      const outcome = canonicalJson({ payload: unserialisable });

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe("E_INPUT_INVALID_VALUE");
      }
    }
  });

  it("refuses a class instance, whose own properties are not all it means", () => {
    const outcome = canonicalJson({ at: new Date(0) });

    expect(outcome.ok).toBe(false);
  });
});
