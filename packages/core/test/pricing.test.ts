import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  PRICING_VERSION,
  formatUsd,
  priceUsage,
  pricingOf,
  usdToMicroUsd,
} from "../src/domain/pricing.js";
import type { PricingOverrides } from "../src/domain/pricing.js";

/**
 * The price list is a reviewed constant (ADR-0009), so these are the two things
 * that must never quietly become true: a model nobody priced being billed at
 * zero, and a total that cannot be added up without drift.
 *
 * The seams are the domain's own functions — `pricingOf`, `priceUsage` and the
 * two USD conversions — because nothing in this ticket touches an adapter: the
 * scheduler that spends money arrives in a later ticket and will call exactly
 * these.
 */

describe("the price list", () => {
  it("refuses a model it has not priced, instead of charging nothing", () => {
    const table = pricingOf();

    assert.equal(table.ok, true, table.ok ? "" : `${table.error.code}: ${table.error.message}`);
    if (!table.ok) {
      return;
    }

    const priced = priceUsage(table.value, "gpt-5-nano", { inputTokens: 1000, outputTokens: 1000 });

    assert.equal(priced.ok, false, "an unpriced model was billed");
    if (!priced.ok) {
      assert.equal(priced.error.code, "E_INPUT_INVALID_VALUE");
      assert.match(priced.error.message, /gpt-5-nano/u, "the refusal names the model");
    }
  });

  it("prices a settlement in whole micro dollars and hands back the version", () => {
    const table = pricingOf();

    assert.equal(table.ok, true);
    if (!table.ok) {
      return;
    }

    // The published prices are per million tokens: $0.15 in, $0.60 out. A
    // thousand in and five hundred out is $0.00015 + $0.00030 = 450 micro.
    const priced = priceUsage(table.value, "gpt-4o-mini", { inputTokens: 1000, outputTokens: 500 });

    assert.equal(priced.ok, true, priced.ok ? "" : `${priced.error.code}: ${priced.error.message}`);
    if (!priced.ok) {
      return;
    }

    assert.deepEqual(priced.value.usage, { inputTokens: 1000, outputTokens: 500, microUsd: 450 });
    assert.equal(priced.value.pricingVersion, PRICING_VERSION, "the settlement says which prices");
  });

  it("adds settlements as integers, each rounded where it was charged", () => {
    const table = pricingOf();

    assert.equal(table.ok, true);
    if (!table.ok) {
      return;
    }

    // gpt-4o is 2500 micro per 1000 input tokens, so one token is 2.5 micro and a
    // settlement must round it: 3. Thirty one-token settlements total 90, and
    // that is what the log holds — re-pricing 30 tokens at once would give 75, a
    // number no provider ever charged. The rule worth pinning is that a total is
    // the sum of settlements, never a re-derivation.
    let total = 0;

    for (let call = 0; call < 30; call += 1) {
      const priced = priceUsage(table.value, "gpt-4o", { inputTokens: 1, outputTokens: 0 });

      assert.equal(priced.ok, true);
      if (!priced.ok) {
        return;
      }

      assert.equal(Number.isInteger(priced.value.usage.microUsd), true, "a settlement is whole");
      total += priced.value.usage.microUsd;
    }

    assert.equal(total, 90);
    assert.equal(Number.isInteger(total), true);
  });
});

describe("price overrides", () => {
  it("restates a price this list already carries, and says so in the version", () => {
    const table = pricingOf({ "gpt-4o-mini": { inputMicroUsdPer1kTokens: 300 } });

    assert.equal(table.ok, true, table.ok ? "" : `${table.error.code}: ${table.error.message}`);
    if (!table.ok) {
      return;
    }

    // The output price was not overridden, so it stays: an override is a
    // restatement of one number, not a replacement of the whole entry.
    assert.notEqual(table.value.version, PRICING_VERSION, "an overridden table keeps its base version");
    assert.match(table.value.version, /gpt-4o-mini=300\/600/u);

    const priced = priceUsage(table.value, "gpt-4o-mini", { inputTokens: 1000, outputTokens: 1000 });

    assert.equal(priced.ok, true);
    if (priced.ok) {
      assert.equal(priced.value.usage.microUsd, 900, "300 in + 600 out");
      assert.equal(priced.value.pricingVersion, table.value.version);
    }
  });

  it("refuses to introduce a model or a price the list cannot carry", () => {
    const cases: readonly [string, PricingOverrides][] = [
      ["an unknown model", { "gpt-5-nano": { inputMicroUsdPer1kTokens: 1 } }],
      ["a fractional price", { "gpt-4o": { inputMicroUsdPer1kTokens: 1.5 } }],
      ["a negative price", { "gpt-4o": { inputMicroUsdPer1kTokens: -1 } }],
    ];

    for (const [label, overrides] of cases) {
      const table = pricingOf(overrides);

      assert.equal(table.ok, false, `${label} was accepted`);
      if (!table.ok) {
        assert.equal(table.error.code, "E_INPUT_INVALID_VALUE");
      }
    }
  });
});

describe("dollars and micro dollars", () => {
  it("reads a dollar budget as whole micro dollars", () => {
    const cases: readonly [number, number][] = [
      [0.01, 10_000],
      [0.3, 300_000],
      [1, 1_000_000],
      [0.000001, 1],
    ];

    for (const [usd, micro] of cases) {
      const parsed = usdToMicroUsd(usd);

      assert.equal(parsed.ok, true, `${String(usd)} was refused`);
      if (parsed.ok) {
        assert.equal(Number.isInteger(parsed.value), true);
        assert.equal(parsed.value, micro, `${String(usd)} is ${String(micro)} micro dollars`);
      }
    }
  });

  it("refuses an amount that is not a dollar figure at all", () => {
    // Zero converts: a run may legitimately have spent nothing. Whether a
    // *budget* may be zero is the ledger's judgement, not the conversion's.
    for (const usd of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const parsed = usdToMicroUsd(usd);

      assert.equal(parsed.ok, false, `${String(usd)} was accepted`);
      if (!parsed.ok) {
        assert.equal(parsed.error.code, "E_INPUT_INVALID_VALUE");
      }
    }

    const zero = usdToMicroUsd(0);

    assert.equal(zero.ok, true);
    if (zero.ok) {
      assert.equal(zero.value, 0);
    }
  });

  it("reports six decimals without a float ever rounding the last one", () => {
    const cases: readonly [number, string][] = [
      [0, "0.000000"],
      [1, "0.000001"],
      [450, "0.000450"],
      [1_000_000, "1.000000"],
      [12_345_678, "12.345678"],
      // 1/3 of a cent is not representable; the integer is what it is.
      [333_333_333_333, "333333.333333"],
    ];

    for (const [micro, text] of cases) {
      assert.equal(formatUsd(micro), text);
      // Round-tripping through the printed form must land back on the same
      // integer, which is the property that makes `cost_usd` a report of the
      // ledger rather than a second, drifting copy of it.
      const back = usdToMicroUsd(Number(text));

      assert.equal(back.ok, true);
      if (back.ok) {
        assert.equal(back.value, micro);
      }
    }
  });
});