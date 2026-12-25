import { z } from "zod";

import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import type { PricingOverrides } from "../domain/pricing.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Which `LlmPort` a run uses. Both are production implementations (ADR-0015):
 * `openai` dials the network, `scripted` answers from a file and is how a run is
 * replayed without a key.
 */
export const LLM_KINDS = ["openai", "scripted"] as const;

export type LlmKind = (typeof LLM_KINDS)[number];

/**
 * Which `SearchPort` a run searches with (S4-09).
 *
 * `brave` dials the provider; `fixture` replays a recorded cassette directory and is
 * how a run is exercised end to end without a key or a socket. Both are production
 * wiring — `fixture` is not a test flag, it is the answer to "show me this run
 * again" — and the two are chosen by one field rather than by a code change.
 */
export const SEARCH_SOURCES = ["brave", "fixture"] as const;

export type SearchSource = (typeof SEARCH_SOURCES)[number];

/**
 * The effective configuration of one process. `apiKey`, `llmApiKey` and
 * `llmScript` are `null` unless the environment supplied them.
 */
export interface Config {
  readonly configVersion: 1;
  readonly baseUrl: string;
  readonly model: string;
  /** Which model port the run builds. `scripted` is a choice, not a test flag. */
  readonly llm: LlmKind;
  /** Which search port the run builds (S4-09). */
  readonly searchSource: SearchSource;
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
  /** The search provider's key. Environment only. */
  readonly apiKey: string | null;
  /** The model provider's key. Environment only. */
  readonly llmApiKey: string | null;
  /** The scripted model's file. Environment only: a path is a harness detail. */
  readonly llmScript: string | null;
  /**
   * The search endpoint to dial, when it is not the provider's own. Environment
   * only: which URL a process talks to is where it is deployed, and a proxy in
   * front of the provider is a deployment rather than a config the repository
   * should carry.
   */
  readonly searchEndpoint: string | null;
  /**
   * The cassette directory `searchSource: "fixture"` replays. Environment only, for
   * the same reason `llmScript` is: which recording a machine holds is a fact about
   * the machine, not about the repository's config.
   */
  readonly searchFixture: string | null;
}

export const CONFIG_DEFAULTS = {
  configVersion: 1,
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  llm: "openai",
  searchSource: "brave",
  logLevel: "info",
  dataDir: ".msa",
  budgetUsd: 0.3,
  pricing: {},
  apiKey: null,
  llmApiKey: null,
  llmScript: null,
  searchEndpoint: null,
  searchFixture: null,
} as const satisfies Config;

/** Fields a flag, an environment variable or the config file may supply. */
export const CONFIG_FIELDS = [
  "baseUrl",
  "model",
  "llm",
  "searchSource",
  "logLevel",
  "dataDir",
  "budgetUsd",
] as const;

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
    llm: z.enum(LLM_KINDS).optional(),
    /**
     * A string, not an enum: the closed set is checked in `loadConfig`, where the
     * refusal can name the field, the value and the alternatives. An enum here would
     * reject the file with zod's wording and `E_INPUT_INVALID`, which is the code for
     * "this file makes no sense" rather than "this value is not one of these".
     */
    searchSource: z.string().min(1).optional(),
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
    llm: z.enum(LLM_KINDS),
    searchSource: z.enum(SEARCH_SOURCES),
    logLevel: z.enum(LOG_LEVELS),
    dataDir: z.string().min(1),
    budgetUsd: z.number().positive(),
    pricing: PricingOverrideSchema,
    apiKey: z.string().min(1).nullable(),
    llmApiKey: z.string().min(1).nullable(),
    llmScript: z.string().min(1).nullable(),
    searchEndpoint: z.url().nullable(),
    searchFixture: z.string().min(1).nullable(),
  })
  .strict() satisfies z.ZodType<Config>;

/** The environment variable the search key arrives in. */
export const API_KEY_ENV = "MSA_API_KEY";

/** The environment variable the model key arrives in. */
export const LLM_API_KEY_ENV = "MSA_LLM_API_KEY";

/** The environment variable that names the scripted model's file. */
export const LLM_SCRIPT_ENV = "MSA_LLM_SCRIPT";

/**
 * The environment variable that points the search at somewhere other than the
 * provider: a proxy, a gateway, or a fixture site on loopback.
 *
 * It exists because the port already allowed it (`endpoint` on the Brave adapter)
 * and nothing could reach it: a run could be pointed at a stand-in model but not
 * a stand-in search, so "one run, offline, end to end" was not expressible.
 */
export const SEARCH_ENDPOINT_ENV = "MSA_SEARCH_ENDPOINT";

/** The environment variable that names the source: `brave` or `fixture`. */
export const SEARCH_SOURCE_ENV = "MSA_SEARCH_SOURCE";

/**
 * The environment variable that names the cassette directory the `fixture` search
 * source replays. Required exactly when `searchSource` is `fixture`.
 */
export const SEARCH_FIXTURE_ENV = "MSA_SEARCH_FIXTURE";

/**
 * The key a search cannot run without, or the input error that says so.
 *
 * The search provider's key is one of two secrets now (`MSA_API_KEY` here,
 * `MSA_LLM_API_KEY` in {@link llmKeyOf}); every caller asks through a function
 * rather than reading `config.apiKey`, so the day a provider needs a different
 * shape there is one place to change.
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

/** The key the `openai` model port cannot run without, or the error that names the variable. */
export function llmKeyOf(config: Config): Result<string, AppError> {
  if (config.llmApiKey === null) {
    return err(
      appError("E_INPUT_INVALID", `the model needs a provider key: set ${LLM_API_KEY_ENV}`, {
        reason: "missing_secret",
        env: LLM_API_KEY_ENV,
      }),
    );
  }

  return ok(config.llmApiKey);
}
