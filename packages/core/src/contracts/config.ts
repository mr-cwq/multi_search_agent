import { z } from "zod";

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
  readonly apiKey: string | null;
}

export const CONFIG_DEFAULTS = {
  configVersion: 1,
  baseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  logLevel: "info",
  dataDir: ".msa",
  budgetUsd: 0.3,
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
export const ConfigFileSchema = z
  .object({
    configVersion: z.literal(1),
    baseUrl: z.url().optional(),
    model: z.string().min(1).optional(),
    logLevel: z.enum(LOG_LEVELS).optional(),
    dataDir: z.string().min(1).optional(),
    budgetUsd: z.number().positive().optional(),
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
    apiKey: z.string().min(1).nullable(),
  })
  .strict() satisfies z.ZodType<Config>;
