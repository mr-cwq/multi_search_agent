import assert from "node:assert/strict";

import { describe, it } from "vitest";

import {
  NEAR_DUPLICATE,
  isNearDuplicate,
  normalizeForShingles,
  shinglesOf,
  similarityOf,
} from "../src/domain/near-duplicate.js";

/**
 * The check that stops a repost from being counted twice, as arithmetic.
 *
 * The numbers here are chosen so the boundary is visible: a set that shares 8 of
 * its 10 windows with another is at exactly 0.8, which the rule counts as "same
 * article"; one fewer shared window drops to 0.64 and it is not.
 */

function windows(count: number, prefix = "w"): ReadonlySet<string> {
  return new Set(Array.from({ length: count }, (_, index) => `${prefix}${String(index)}`));
}

describe("shingles", () => {
  it("normalizes case and whitespace before cutting", () => {
    assert.equal(normalizeForShingles("  A  b\n\nC "), "a b c");
  });

  it("cuts a text into 5-character windows that overlap by four", () => {
    const shingles = shinglesOf("abcdefgh");

    assert.deepEqual([...shingles], ["abcde", "bcdef", "cdefg", "defgh"]);
    assert.equal(NEAR_DUPLICATE.shingleSize, 5);
  });

  it("treats a text shorter than one window as its own single shingle", () => {
    assert.deepEqual([...shinglesOf("abc")], ["abc"]);
    assert.deepEqual([...shinglesOf("   ")], []);
  });

  it("clamps a window width that is not a positive whole number instead of refusing to run", () => {
    assert.deepEqual([...shinglesOf("abc", 0)], ["a", "b", "c"]);
    assert.deepEqual([...shinglesOf("abc", 1.5)], ["a", "b", "c"]);
    assert.equal(shinglesOf("abcdef", Number.NaN).size, 2, "a non-number falls back to the default");
  });
});

describe("similarity", () => {
  it("is 1 for the same text twice, whatever the formatting", () => {
    const left = shinglesOf("the same words, spaced   differently");
    const right = shinglesOf("The Same Words, Spaced Differently");

    assert.equal(similarityOf(left, right), 1);
  });

  it("is 0 for two texts with nothing in common", () => {
    assert.equal(similarityOf(shinglesOf("abcdefghij"), shinglesOf("0123456789")), 0);
  });

  it("is 1 for two empty texts and 0 for one", () => {
    assert.equal(similarityOf(new Set(), new Set()), 1);
    assert.equal(similarityOf(new Set(), windows(3)), 0);
  });

  it("counts the boundary as similar: 8 shared windows of 10 union to exactly 0.8", () => {
    const left = windows(10);
    const right = new Set([...windows(8), "x", "y"].slice(0, 8));

    assert.equal(similarityOf(left, right), 0.8);
    assert.equal(isNearDuplicate(left, right), true, "0.8 is inside the rule");
  });

  it("does not let one missing window through: 7 shared of 13 is not the same article", () => {
    const left = windows(10);
    const right = new Set([...windows(7), "x", "y", "z"]);

    assert.equal(similarityOf(left, right), 7 / 13);
    assert.equal(isNearDuplicate(left, right), false);
  });

  it("takes a threshold from the caller, so an eval can move it either way", () => {
    const left = windows(10);
    const right = new Set([...windows(8), "x", "y"]);

    assert.equal(similarityOf(left, right), 8 / 12);
    assert.equal(isNearDuplicate(left, right, 0.95), false);
    assert.equal(isNearDuplicate(left, right, 0.6), true);
  });
});
