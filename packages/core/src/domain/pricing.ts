import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";
import type { Usage } from "./usage.js";

/**
 * What one model's tokens cost, in integer micro dollars, from a price list that
 * is a reviewed code constant (ADR-0009).
 *
 * Two decisions live here and nowhere else.
 *
 * **The unit is micro dollars per 1000 tokens.** Prices are quoted by providers
 * per million tokens in fractional cents, which is a unit no ledger can add up.
 * A token is worth a fraction of a micro dollar, so per-token integer prices do
 * not exist; per 1000 tokens they do, and a settlement rounds once, per segment,
 * to a whole micro dollar. After that every number in the system is an integer.
 *
 * **An unknown model is a refusal, not a free call.** A price list that answers
 * "0" for a model it has never heard of turns a configuration mistake into a run
 * that reports it spent nothing, which is worse than a run that fails: the
 * budget ledger would happily let it keep going. `E_INPUT_INVALID_VALUE` stops it
 * at the first settlement, and the message names the model so the fix is obvious.
 */

/** The reviewed price list's version. Changes when a price here changes. */
export const PRICING_VERSION = "2026-12-01";

/**
 * The one conversion factor. A dollar reaches this codebase once, as a budget
 * typed by a person; from `usdToMicroUsd` onwards every amount is an integer and
 * the only place it becomes a decimal again is `formatUsd`, in a report.
 */
export const MICRO_USD_PER_USD = 1_000_000;

export interface ModelPrice {
  readonly inputMicroUsdPer1kTokens: number;
  readonly outputMicroUsdPer1kTokens: number;
}

/**
 * One restated unit price. The `| undefined` is load-bearing under
 * `exactOptionalPropertyTypes`: a config file may restate the input price and
 * leave the output price alone, which is a key that is absent, not a key set to
 * "unknown".
 */
export interface PricingOverride {
  readonly inputMicroUsdPer1kTokens?: number | undefined;
  readonly outputMicroUsdPer1kTokens?: number | undefined;
}

export type PricingOverrides = Readonly<Record<string, PricingOverride>>;

/** Per 1000 tokens, in micro dollars: gpt-4o-mini is $0.15/$0.60 per million. */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "gpt-4o-mini": { inputMicroUsdPer1kTokens: 150, outputMicroUsdPer1kTokens: 600 },
  "gpt-4o": { inputMicroUsdPer1kTokens: 2_500, outputMicroUsdPer1kTokens: 10_000 },
};

export interface PricingTable {
  /**
   * Which price list these numbers came from, written into every `step.ended`.
   * Overrides do not get to keep the base version: an account that cannot say
   * which prices it was charged at cannot be re-added up later (ADR-0009).
   */
  readonly version: string;
  readonly prices: Readonly<Record<string, ModelPrice>>;
}

export interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** What `step.ended` needs: the segments it was priced from, and their total. */
export interface PricedUsage {
  readonly usage: Usage;
  readonly pricingVersion: string;
}

/** A settlement rounds half up, per segment, so every total is a whole micro dollar. */
function microUsdOf(tokens: number, per1k: number): number {
  return Math.round((tokens * per1k) / 1000);
}

/**
 * The effective price list. `overrides` may restate the unit prices of models
 * this file already prices — and may not introduce one: a price list that an
 * environment variable can extend is a budget check that an environment variable
 * can defeat.
 */
export function pricingOf(overrides: PricingOverrides = {}): Result<PricingTable, AppError> {
  const names = Object.keys(overrides).sort();

  if (names.length === 0) {
    return ok({ version: PRICING_VERSION, prices: MODEL_PRICES });
  }

  const prices: Record<string, ModelPrice> = { ...MODEL_PRICES };
  const stamped: string[] = [];

  for (const name of names) {
    const base = MODEL_PRICES[name];

    if (base === undefined) {
      return err(
        appError(
          "E_INPUT_INVALID_VALUE",
          `pricing override names ${name}, which the price list does not carry; a new model is a reviewed change to domain/pricing.ts, not configuration`,
          { model: name },
        ),
      );
    }

    const override = overrides[name] ?? {};
    const input = override.inputMicroUsdPer1kTokens ?? base.inputMicroUsdPer1kTokens;
    const output = override.outputMicroUsdPer1kTokens ?? base.outputMicroUsdPer1kTokens;

    for (const [field, value] of [
      ["inputMicroUsdPer1kTokens", input],
      ["outputMicroUsdPer1kTokens", output],
    ] as const) {
      if (!Number.isInteger(value) || value < 0) {
        return err(
          appError(
            "E_INPUT_INVALID_VALUE",
            `pricing override ${name}.${field} must be a whole number of micro dollars, not ${String(value)}`,
            { model: name, field },
          ),
        );
      }
    }

    prices[name] = { inputMicroUsdPer1kTokens: input, outputMicroUsdPer1kTokens: output };
    stamped.push(`${name}=${String(input)}/${String(output)}`);
  }

  // Readable rather than hashed: an operator comparing a stored `pricingVersion`
  // against this file should be able to see the difference without a tool.
  return ok({ version: `${PRICING_VERSION}+ov(${stamped.join(";")})`, prices });
}

/** One model's prices, or the refusal that says the list does not carry it. */
export function priceOfModel(table: PricingTable, model: string): Result<ModelPrice, AppError> {
  const price = table.prices[model];

  if (price === undefined) {
    return err(
      appError(
        "E_INPUT_INVALID_VALUE",
        `model ${model} has no price in ${table.version}; add it to domain/pricing.ts`,
        { model, pricingVersion: table.version },
      ),
    );
  }

  return ok(price);
}

/**
 * The one place tokens become money. Everything that reports a cost — a
 * pre-flight estimate and a post-call settlement alike — goes through this, so an
 * estimate and its settlement can never be priced by two different rules.
 */
export function priceUsage(
  table: PricingTable,
  model: string,
  tokens: TokenCounts,
): Result<PricedUsage, AppError> {
  const price = priceOfModel(table, model);

  if (!price.ok) {
    return price;
  }

  for (const [field, value] of [
    ["inputTokens", tokens.inputTokens],
    ["outputTokens", tokens.outputTokens],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) {
      return err(
        appError(
          "E_INPUT_INVALID_VALUE",
          `${field} must be a whole number of tokens, not ${String(value)}`,
          { model, field },
        ),
      );
    }
  }

  const microUsd =
    microUsdOf(tokens.inputTokens, price.value.inputMicroUsdPer1kTokens) +
    microUsdOf(tokens.outputTokens, price.value.outputMicroUsdPer1kTokens);

  return ok({
    usage: { inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, microUsd },
    pricingVersion: table.version,
  });
}

/**
 * A dollar amount as whole micro dollars, at the one boundary where a person's
 * number enters. It is deliberately strict: a budget below one micro dollar, a
 * negative one, or a value that is not a number is a typo, and accepting it as
 * zero would make "the run spent nothing" indistinguishable from "there was
 * nothing to spend".
 */
export function usdToMicroUsd(usd: number): Result<number, AppError> {
  if (!Number.isFinite(usd) || usd < 0) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `a dollar amount must be zero or more, not ${String(usd)}`, {
        usd: String(usd),
      }),
    );
  }

  // Zero converts to zero: a run that spent nothing is a fact, not a typo. The
  // rule that a *budget* must be positive belongs to `openBudget`.
  return ok(Math.round(usd * MICRO_USD_PER_USD));
}

/**
 * Micro dollars as `cost_usd`: six decimals, built by string, never by
 * `toFixed(usd)`. The integer is split on the decimal point rather than divided
 * by a million, so the last digit is the one that was charged — a float division
 * followed by rounding is exactly the drift the integer unit exists to avoid.
 */
export function formatUsd(microUsd: number): string {
  const sign = microUsd < 0 ? "-" : "";
  const absolute = Math.abs(microUsd);
  const whole = Math.floor(absolute / MICRO_USD_PER_USD);
  const fraction = absolute % MICRO_USD_PER_USD;

  return `${sign}${String(whole)}.${String(fraction).padStart(6, "0")}`;
}