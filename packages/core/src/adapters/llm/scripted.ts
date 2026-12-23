import { readFile, rename, writeFile } from "node:fs/promises";

import { appError, isAppError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { MODEL_PRICES, priceUsage, pricingOf } from "../../domain/pricing.js";
import type { PricingTable, TokenCounts } from "../../domain/pricing.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";
import type { LlmCompletion, LlmPort } from "../../ports/llm.js";

/**
 * A model that answers from a file. Not a test double: it is a `LlmPort` chosen
 * by `config.llm = "scripted"`, and it lives in `adapters/` because it is a
 * production implementation of a production port (ADR-0015).
 *
 * The script file is also the consumption log. Every turn it hands out is
 * followed by the cursor being written back to the same file, so "did this run
 * call the model twice because it was resumed?" is answered by reading a number
 * instead of by trusting a process that is already dead. That is the same idea
 * as a cassette (ADR-0005), applied to a different port.
 *
 * The file may be authored either way:
 *
 * - a bare array `[{text, usage}, …]`, which is what a person writes;
 * - `{version: 1, cursor, entries}`, which is what the adapter leaves behind.
 *
 * Both are read; only the object form is written, because the cursor has to live
 * somewhere and the entries must stay readable after it moves.
 */

/** One prepared answer, with what it claims to have cost in tokens. */
export interface ScriptedTurn {
  readonly text: string;
  readonly tokens: TokenCounts;
}

export interface ScriptedScript {
  readonly version: number;
  readonly cursor: number;
  readonly entries: readonly ScriptedTurn[];
}

export const SCRIPTED_SCRIPT_VERSION = 1;

export interface ScriptedLlmOptions {
  /** The script file. It is read once per call, so an edit between calls takes effect. */
  readonly path: string;
}

function malformed(path: string, detail: string): AppError {
  return appError("E_INPUT_INVALID", `scripted llm script ${path} is ${detail}`, { path });
}

function turnOf(path: string, raw: unknown, index: number): ScriptedTurn {
  if (typeof raw !== "object" || raw === null) {
    throw malformed(path, `not an answer at entry ${String(index)}`);
  }

  const entry = raw as { text?: unknown; usage?: unknown };
  const usage = entry.usage as { inputTokens?: unknown; outputTokens?: unknown } | undefined;

  if (typeof entry.text !== "string") {
    throw malformed(path, `missing text at entry ${String(index)}`);
  }
  if (
    usage === undefined ||
    usage === null ||
    !Number.isInteger(usage.inputTokens) ||
    !Number.isInteger(usage.outputTokens)
  ) {
    // Without a token count the call cannot be priced, and a call priced at zero
    // is the one thing ADR-0009 refuses outright.
    throw malformed(path, `missing usage.inputTokens/outputTokens at entry ${String(index)}`);
  }

  return {
    text: entry.text,
    tokens: { inputTokens: usage.inputTokens as number, outputTokens: usage.outputTokens as number },
  };
}

function parseScript(path: string, raw: string): ScriptedScript {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw malformed(path, `not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (Array.isArray(parsed)) {
    return {
      version: SCRIPTED_SCRIPT_VERSION,
      cursor: 0,
      entries: parsed.map((entry, index) => turnOf(path, entry, index)),
    };
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw malformed(path, "neither an array of answers nor {version, cursor, entries}");
  }

  const script = parsed as { cursor?: unknown; entries?: unknown };
  if (!Number.isInteger(script.cursor) || (script.cursor as number) < 0) {
    throw malformed(path, "missing a whole-number cursor");
  }
  if (!Array.isArray(script.entries)) {
    throw malformed(path, "missing its entries array");
  }

  const entries = script.entries.map((entry, index) => turnOf(path, entry, index));
  const cursor = script.cursor as number;
  if (cursor > entries.length) {
    throw malformed(path, `at cursor ${String(cursor)} of ${String(entries.length)} entries`);
  }

  return { version: SCRIPTED_SCRIPT_VERSION, cursor, entries };
}

async function readScript(path: string): Promise<ScriptedScript> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    throw malformed(path, `unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }

  return parseScript(path, raw);
}

/**
 * Written to a sibling and renamed over the original, so a kill during the write
 * leaves either the old cursor or the new one — never half a file, which would be
 * a script nobody can read and therefore a cursor nobody can trust.
 *
 * The on-disk key stays `usage`, the shape an author writes (ADR-0015); the
 * adapter's own field is `tokens` because what a port hands a caller is counts,
 * and what a file states is what the model claims it spent.
 */
async function writeScript(path: string, script: ScriptedScript): Promise<void> {
  const staging = `${path}.${String(process.pid)}.tmp`;
  const body = {
    version: SCRIPTED_SCRIPT_VERSION,
    cursor: script.cursor,
    entries: script.entries.map((entry) => ({ text: entry.text, usage: entry.tokens })),
  };

  await writeFile(staging, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  await rename(staging, path);
}

export function createScriptedLlmPort(options: ScriptedLlmOptions): LlmPort {
  return {
    complete: async (): Promise<Result<LlmCompletion, AppError>> => {
      let script: ScriptedScript;
      try {
        script = await readScript(options.path);
      } catch (error) {
        return err(isAppError(error) ? error : malformed(options.path, "unreadable"));
      }

      const turn = script.entries[script.cursor];
      if (turn === undefined) {
        // Not an empty answer: an empty answer would look like a model that said
        // nothing, and "called one time too many" is exactly the regression this
        // adapter exists to catch.
        return err(
          appError(
            "E_INTERNAL",
            `scripted llm script ${options.path} is exhausted at turn ${String(script.cursor)} of ${String(script.entries.length)}`,
            { path: options.path, turn: String(script.cursor), entries: String(script.entries.length) },
          ),
        );
      }

      // Persisted before the answer is handed over: if this process dies on the
      // next line, the turn still counts as spent.
      try {
        await writeScript(options.path, { ...script, cursor: script.cursor + 1 });
      } catch (error) {
        return err(
          appError("E_INTERNAL", `scripted llm script ${options.path} could not record its cursor`, {
            path: options.path,
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      }

      return ok({ text: turn.text, tokens: turn.tokens });
    },
  };
}

/**
 * The `budgetHog` variant (ADR-0015): `turns` answers whose usages price to
 * *exactly* the budget, split evenly.
 *
 * Exact, not approximate, because the thing it drives is the boundary — a run
 * that degrades one micro dollar early and a run that overruns one micro dollar
 * late are different bugs, and an approximate fixture cannot tell them apart. So
 * the split is refused when it does not land on whole micro dollars and whole
 * token counts, rather than rounded into a fixture that proves nothing.
 */
export function budgetHogEntries(
  totalMicroUsd: number,
  model = "gpt-4o-mini",
  turns = 2,
): Result<readonly ScriptedTurn[], AppError> {
  if (!Number.isInteger(totalMicroUsd) || totalMicroUsd <= 0) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `a budget hog needs a positive whole micro-dollar budget`, {
        totalMicroUsd: String(totalMicroUsd),
      }),
    );
  }
  if (!Number.isInteger(turns) || turns < 1) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `a budget hog needs at least one turn`, { turns: String(turns) }),
    );
  }
  if (totalMicroUsd % turns !== 0) {
    return err(
      appError(
        "E_INPUT_INVALID_VALUE",
        `${String(totalMicroUsd)} micro dollars does not split into ${String(turns)} equal turns`,
        { totalMicroUsd: String(totalMicroUsd), turns: String(turns) },
      ),
    );
  }

  const table = pricingOf({});
  if (!table.ok) {
    return table;
  }

  const price = MODEL_PRICES[model];
  if (price === undefined) {
    return err(
      appError("E_INPUT_INVALID_VALUE", `no price for ${model}, so a budget hog cannot be exact`, { model }),
    );
  }

  const share = totalMicroUsd / turns;
  const tokens = tokensPricingTo(model, share, table.value);
  if (!tokens.ok) {
    return tokens;
  }

  return ok(Array.from({ length: turns }, (_unused, index) => ({
    text: `budget hog turn ${String(index + 1)}`,
    tokens: tokens.value,
  })));
}

/**
 * The smallest output-token count that prices to exactly `microUsd`, checked
 * against the real settlement function — the search is arithmetic, the proof is
 * `priceUsage` for this model.
 */
function tokensPricingTo(
  model: string,
  microUsd: number,
  table: PricingTable,
): Result<TokenCounts, AppError> {
  const price = MODEL_PRICES[model];
  const outputPer1k = price?.outputMicroUsdPer1kTokens ?? 0;

  if (outputPer1k <= 0) {
    return err(
      appError("E_INPUT_INVALID_VALUE", "a budget hog needs a model whose output tokens cost something", {
        model,
      }),
    );
  }

  const floor = Math.floor((microUsd * 1000) / outputPer1k);

  for (const candidate of [floor, floor + 1, floor + 2]) {
    if (candidate < 0) {
      continue;
    }

    const tokens: TokenCounts = { inputTokens: 0, outputTokens: candidate };
    const priced = priceUsage(table, model, tokens);

    if (priced.ok && priced.value.usage.microUsd === microUsd) {
      return ok(tokens);
    }
  }

  return err(
    appError(
      "E_INPUT_INVALID_VALUE",
      `no whole token count prices to ${String(microUsd)} micro dollars at ${String(outputPer1k)} per 1000`,
      { microUsd: String(microUsd), outputMicroUsdPer1kTokens: String(outputPer1k) },
    ),
  );
}
