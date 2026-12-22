import { readFile } from "node:fs/promises";

import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";

import type { ConfigFileText } from "./load-config.js";

export interface ReadConfigFileOptions {
  /** A file the user named explicitly must exist; an implied one may not. */
  readonly required: boolean;
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export async function readConfigFile(
  path: string,
  options: ReadConfigFileOptions,
): Promise<Result<ConfigFileText | null, AppError>> {
  try {
    const text = await readFile(path, "utf8");

    return ok({ path, text });
  } catch (error) {
    if (!options.required && isNotFound(error)) {
      return ok(null);
    }

    const reason = error instanceof Error ? error.message : String(error);

    return err(appError("E_INPUT_INVALID", `config file ${path} cannot be read: ${reason}`, { file: path }));
  }
}
