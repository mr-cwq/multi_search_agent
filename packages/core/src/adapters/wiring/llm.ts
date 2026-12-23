import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import { LLM_SCRIPT_ENV, llmKeyOf } from "../../contracts/config.js";
import type { Config } from "../../contracts/config.js";
import type { LlmPort } from "../../ports/llm.js";
import { createOpenAiLlmPort } from "../llm/openai.js";
import type { LlmTransport } from "../llm/openai.js";
import { createScriptedLlmPort } from "../llm/scripted.js";

/**
 * Builds the model port a run was configured for. One place decides, so the CLI
 * and any future caller cannot disagree about what `config.llm` means.
 *
 * A configuration that cannot produce a port is an input error at startup, not a
 * failure mid-run: a run that discovers on its first plan call that the script
 * path was never set has already spent the money for its creation.
 */
export interface LlmWiringOptions {
  /** A test or a replay hands its own transport; production lets the adapter dial. */
  readonly transport?: LlmTransport;
  readonly timeoutMs?: number;
}

export function createLlmFromConfig(config: Config, options: LlmWiringOptions = {}): Result<LlmPort, AppError> {
  switch (config.llm) {
    case "scripted": {
      if (config.llmScript === null) {
        return err(
          appError("E_INPUT_INVALID", `the scripted model needs a script: set ${LLM_SCRIPT_ENV}`, {
            reason: "missing_script",
            env: LLM_SCRIPT_ENV,
          }),
        );
      }

      return ok(createScriptedLlmPort({ path: config.llmScript }));
    }
    case "openai": {
      const key = llmKeyOf(config);
      if (!key.ok) {
        return key;
      }

      return ok(
        createOpenAiLlmPort({
          apiKey: key.value,
          baseUrl: config.baseUrl,
          model: config.model,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options.transport === undefined ? {} : { transport: options.transport }),
        }),
      );
    }
    default: {
      const unhandled: never = config.llm;

      return err(appError("E_INTERNAL", `unknown model kind ${String(unhandled)}`));
    }
  }
}
