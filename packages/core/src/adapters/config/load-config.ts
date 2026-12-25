import { parse as parseJsonc } from "jsonc-parser";
import type { ParseError } from "jsonc-parser";

import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { pricingOf } from "../../domain/pricing.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import { CONFIG_DEFAULTS, CONFIG_FIELDS, ConfigFileSchema, ConfigSchema, LLM_API_KEY_ENV, LLM_SCRIPT_ENV, SEARCH_ENDPOINT_ENV, SEARCH_FIXTURE_ENV, SEARCH_SOURCE_ENV, SEARCH_SOURCES } from "../../contracts/config.js";
import type { Config, ConfigField, ConfigFile, SearchSource } from "../../contracts/config.js";
import { issuePath } from "../../contracts/parse.js";

export interface ConfigFileText {
  readonly path: string;
  readonly text: string;
}

export interface ConfigSources {
  /** Flag values keyed by camelCase field name or its kebab-case spelling. */
  readonly flags: Readonly<Record<string, string | undefined>>;
  /** The whole environment; `MSA_*` entries are read, the rest is ignored. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly file: ConfigFileText | null;
}

const ENV_KEYS: Readonly<Record<ConfigField | "apiKey", string>> = {
  baseUrl: "MSA_BASE_URL",
  model: "MSA_MODEL",
  llm: "MSA_LLM",
  searchSource: SEARCH_SOURCE_ENV,
  logLevel: "MSA_LOG_LEVEL",
  dataDir: "MSA_DATA_DIR",
  budgetUsd: "MSA_BUDGET_USD",
  apiKey: "MSA_API_KEY",
};

function kebab(field: string): string {
  return field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** An empty string counts as "not supplied", so `MSA_API_KEY=` clears it. */
function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

function fromFlags(flags: ConfigSources["flags"], field: ConfigField): string | undefined {
  return nonEmpty(flags[field]) ?? nonEmpty(flags[kebab(field)]);
}

function fromEnv(env: ConfigSources["env"], field: ConfigField | "apiKey"): string | undefined {
  return nonEmpty(env[ENV_KEYS[field]]);
}

function describeJsonFailure(file: ConfigFileText, error: unknown): AppError {
  const message = error instanceof Error ? error.message : String(error);
  const located = locateJsonError(file.text);
  const where = located === null ? "" : ` (line ${located.line} column ${located.column})`;

  return appError("E_INPUT_INVALID", `config file ${file.path} is not valid JSON${where}: ${message}`, {
    file: file.path,
  });
}

/**
 * V8's message sometimes has no position at all, so the offset comes from a
 * second, position-only parser. `JSON.parse` above stays the authority on what
 * is accepted; this one only says where the file went wrong.
 */
function locateJsonError(text: string): { line: number; column: number } | null {
  const errors: ParseError[] = [];
  parseJsonc(text, errors, { allowTrailingComma: false, disallowComments: true });
  const first = errors[0];

  return first === undefined ? null : locate(text, first.offset);
}

function locate(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < clamped; index += 1) {
    if (text[index] === "\n") {
      line += 1;
      lineStart = index + 1;
    }
  }

  return { line, column: clamped - lineStart + 1 };
}

function describeFileFailure(file: ConfigFileText, issues: string, where: string): AppError {
  const detail = where === "" ? issues : `${where}: ${issues}`;

  return appError("E_INPUT_INVALID", `config file ${file.path} is invalid: ${detail}`, {
    file: file.path,
  });
}

function readFileValues(file: ConfigFileText): Result<ConfigFile, AppError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text);
  } catch (error) {
    return err(describeJsonFailure(file, error));
  }

  const validated = ConfigFileSchema.safeParse(parsed);
  if (!validated.success) {
    const first = validated.error.issues[0];
    return err(describeFileFailure(file, first?.message ?? "invalid value", issuePath(validated.error)));
  }

  return ok(validated.data);
}

function readNumber(field: ConfigField, value: string | number): Result<number, AppError> {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `config key ${field} must be a number, got "${String(value)}"`, {
        key: field,
      }),
    );
  }

  return ok(parsed);
}

/**
 * The search source, checked against its closed set here rather than by the schema.
 *
 * The refusal has to be actionable from the message alone — the field, the value it
 * got, and the values it may have — so it is written out rather than delegated to
 * zod's wording. `E_INPUT_INVALID_VALUE` is the code for "this value is not one of
 * these"; the file-level `E_INPUT_INVALID` would say the whole config made no sense.
 */
function readSearchSource(value: string | number | undefined): Result<SearchSource, AppError> {
  if (value === undefined) {
    return ok(CONFIG_DEFAULTS.searchSource);
  }

  const named = String(value);
  const found = SEARCH_SOURCES.find((source) => source === named);

  if (found === undefined) {
    const allowed = SEARCH_SOURCES.map((source) => `"${source}"`).join(", ");

    return err(
      appError("E_INPUT_INVALID_VALUE", `config key searchSource must be one of ${allowed}, got "${named}"`, {
        key: "searchSource",
        allowed: SEARCH_SOURCES.join(","),
      }),
    );
  }

  return ok(found);
}

/**
 * Merge order per key: flag > environment > file > default. Secrets are the one
 * exception: `apiKey` is read from the environment and nowhere else.
 */
export function loadConfig(sources: ConfigSources): Result<Config, AppError> {
  let fileValues: Partial<ConfigFile> = {};
  if (sources.file !== null) {
    const read = readFileValues(sources.file);
    if (!read.ok) {
      return read;
    }
    fileValues = read.value;
  }

  const provided: Partial<Record<ConfigField, string | number>> = {};
  for (const field of CONFIG_FIELDS) {
    const raw = fromFlags(sources.flags, field) ?? fromEnv(sources.env, field) ?? fileValues[field];
    if (typeof raw === "string" || typeof raw === "number") {
      provided[field] = raw;
    }
  }

  const budget = readNumber("budgetUsd", provided.budgetUsd ?? CONFIG_DEFAULTS.budgetUsd);
  if (!budget.ok) {
    return budget;
  }

  const searchSource = readSearchSource(provided.searchSource);
  if (!searchSource.ok) {
    return searchSource;
  }

  const candidate = {
    configVersion: CONFIG_DEFAULTS.configVersion,
    baseUrl: provided.baseUrl ?? CONFIG_DEFAULTS.baseUrl,
    model: provided.model ?? CONFIG_DEFAULTS.model,
    llm: provided.llm ?? CONFIG_DEFAULTS.llm,
    searchSource: searchSource.value,
    logLevel: provided.logLevel ?? CONFIG_DEFAULTS.logLevel,
    dataDir: provided.dataDir ?? CONFIG_DEFAULTS.dataDir,
    budgetUsd: budget.value,
    // Prices may only come from the file: a flag is a shell history entry and an
    // environment variable is a deployment accident, but a restated unit price is
    // an accounting decision that belongs in the reviewed config (ADR-0009).
    pricing: fileValues.pricing ?? {},
    apiKey: fromEnv(sources.env, "apiKey") ?? null,
    llmApiKey: nonEmpty(sources.env[LLM_API_KEY_ENV]) ?? null,
    llmScript: nonEmpty(sources.env[LLM_SCRIPT_ENV]) ?? null,
    searchEndpoint: nonEmpty(sources.env[SEARCH_ENDPOINT_ENV]) ?? null,
    searchFixture: nonEmpty(sources.env[SEARCH_FIXTURE_ENV]) ?? null,
  };

  const validated = ConfigSchema.safeParse(candidate);
  if (!validated.success) {
    const first = validated.error.issues[0];
    const where = issuePath(validated.error);
    return err(
      appError(
        "E_INPUT_INVALID_VALUE",
        `config key ${where} is invalid: ${first?.message ?? "invalid value"}`,
        { key: where },
      ),
    );
  }

  // A price override is checked here, where a person can still see the file name
  // and fix it, rather than at the first settlement of a run that has already
  // spent money. The table itself is built by the caller from `config.pricing`.
  const prices = pricingOf(validated.data.pricing);
  if (!prices.ok) {
    return prices;
  }

  return ok(validated.data);
}

/** The display form of a config: neither secret is printable. */
export type PublicConfig = Omit<Config, "apiKey" | "llmApiKey"> & {
  readonly apiKey: "***" | null;
  readonly llmApiKey: "***" | null;
};

export function maskSecrets(config: Config): PublicConfig {
  return {
    ...config,
    apiKey: config.apiKey === null ? null : "***",
    llmApiKey: config.llmApiKey === null ? null : "***",
  };
}
