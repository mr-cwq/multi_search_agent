import { z } from "zod";

import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import type { PricingOverrides } from "../domain/pricing.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * The effective configuration of one process. `apiKey` is the only secret and
 * it is `null` unless the environment supplied it.
 */


export interface Config {
  readonly configVersion: 1;
  readonly baseUrl: string;
  readonly model: string;
  readonly logLevel: LogLevel;
  readonly dataDir: string;
  readonly budgetUsd: number;
  /**
   * Empty unless the config file restated a price (ADR-0009). A restatement may
   * not introduce a model: a price an environment can invent is a budget check an
   * environment can defeat, so an unknown name is refused where the table is
   * built (`pricingOf`), not silently carried here.
   */
  readonly pricing: PricingOverrides;
  readonly apiKey: string | null;
}

export const CONFIG_DEFAULTS = {
  configVersion: 1,
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  logLevel: "info",
  dataDir: ".msa",
  budgetUsd: 0.3,
  pricing: {},
  apiKey: null,
} as const satisfies Config;

/** Fields a flag, an environment variable or the config file may supply. */
export const CONFIG_FIELDS = ["baseUrl", "model", "logLevel", "dataDir", "budgetUsd"] as const;

export type ConfigField = (typeof CONFIG_FIELDS)[number];

/**
 * The on-disk shape. `configVersion` is required so a future schema change can
 * be detected instead of silently misread; `apiKey` is accepted but never used
 * (secrets come from the environment only), which is why it stays declared
 * rather than rejected as an unknown key.
 */
const PricingOverrideSchema = z
  .record(
    z.string().min(1),
    z
      .object({
        inputMicroUsdPer1kTokens: z.number().int().nonnegative().optional(),
        outputMicroUsdPer1kTokens: z.number().int().nonnegative().optional(),
      })
      .strict(),
  )
  .describe("unit prices, in micro dollars per 1000 tokens, for models the price list already carries");

export const ConfigFileSchema = z
  .object({
    configVersion: z.literal(1),
    baseUrl: z.url().optional(),
    model: z.string().min(1).optional(),
    logLevel: z.enum(LOG_LEVELS).optional(),
    dataDir: z.string().min(1).optional(),
    budgetUsd: z.number().positive().optional(),
    pricing: PricingOverrideSchema.optional(),
    apiKey: z.string().optional(),
  })
  .strict();

export type ConfigFile = z.infer<typeof ConfigFileSchema>;

export const ConfigSchema = z
  .object({
    configVersion: z.literal(1),
    baseUrl: z.url(),
    model: z.string().min(1),
    logLevel: z.enum(LOG_LEVELS),
    dataDir: z.string().min(1),
    budgetUsd: z.number().positive(),
    pricing: PricingOverrideSchema,
    apiKey: z.string().min(1).nullable(),
  })
  .strict() satisfies z.ZodType<Config>;

/** The environment variable the search key arrives in. */
export const API_KEY_ENV = "MSA_API_KEY";

/**
 * The key a search cannot run without, or the input error that says so.
 *
 * v0.1.0 has one secret, `MSA_API_KEY`, and it is the search provider's key: the
 * only thing a run does with the outside world before S2 adds a model. When a
 * second secret arrives this becomes a per-consumer lookup, so every caller
 * already asks through a function instead of reading `config.apiKey` itself.
 *
 * The message names the variable and never the value — this string can end up in
 * a log line or a terminal, and a key that leaks into either is a key to rotate.
 */
export function searchKeyOf(config: Config): Result<string, AppError> {
  if (config.apiKey === null) {
    return err(
      appError("E_INPUT_INVALID", `search needs a provider key: set ${API_KEY_ENV}`, {
        reason: "missing_secret",
        env: API_KEY_ENV,
      }),
    );
  }

  return ok(config.apiKey);
}
