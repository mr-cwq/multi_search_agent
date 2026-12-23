import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadConfig } from "../src/adapters/config/load-config.js";
import { createDeterministicRewriter } from "../src/adapters/rewrite/deterministic.js";
import { createLlmFromConfig } from "../src/adapters/wiring/llm.js";
import { planResearch } from "../src/application/plan-research.js";
import type { Config } from "../src/contracts/config.js";
import { priceUsage, pricingOf } from "../src/domain/pricing.js";

const QUESTION = "How does SQLite FTS5 rank matches?";

const SCRIPT = [
  {
    text: JSON.stringify({
      queries: ["sqlite fts5 bm25", "sqlite fts5 ranking explained", "sqlite fts5 ranking comparison"],
      dimension: "comparison",
      outline: ["How FTS5 ranks", "What its ranking compares to"],
    }),
    usage: { inputTokens: 210, outputTokens: 96 },
  },
];

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "msa-plan-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function scriptedConfig(): Promise<{ config: Config; scriptPath: string }> {
  const scriptPath = join(workspace, "llm.json");
  await writeFile(scriptPath, JSON.stringify(SCRIPT), "utf8");

  const loaded = loadConfig({
    flags: {},
    // No search key and no model key: the whole point of this path.
    env: { MSA_LLM: "scripted", MSA_LLM_SCRIPT: scriptPath },
    file: null,
  });

  expect(loaded.ok).toBe(true);
  if (!loaded.ok) {
    throw loaded.error;
  }

  return { config: loaded.value, scriptPath };
}

describe("a run configured with the scripted model", () => {
  it("plans the whole way through with no key and no network", async () => {
    const { config, scriptPath } = await scriptedConfig();

    expect(config.llm).toBe("scripted");
    expect(config.apiKey).toBeNull();
    expect(config.llmApiKey).toBeNull();

    const llm = createLlmFromConfig(config);
    expect(llm.ok).toBe(true);
    if (!llm.ok) {
      return;
    }

    const outcome = await planResearch(QUESTION, { llm: llm.value, rewriter: createDeterministicRewriter() });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }

    expect(outcome.value.source).toBe("plan");
    expect(outcome.value.queries).toHaveLength(3);
    expect(outcome.value.degrade).toBeNull();

    // The script is the consumption log: the turn it handed out is on disk.
    const written = JSON.parse(await readFile(scriptPath, "utf8")) as { cursor: number };
    expect(written.cursor).toBe(1);

    // And what it spent has a price, because the tokens came through the port.
    const table = pricingOf(config.pricing);
    expect(table.ok).toBe(true);
    if (!table.ok) {
      return;
    }
    const spent = outcome.value.spent[0];
    assert.ok(spent !== undefined);
    const priced = priceUsage(table.value, config.model, spent);
    expect(priced.ok).toBe(true);
    if (priced.ok) {
      expect(priced.value.usage.microUsd).toBeGreaterThan(0);
      expect(priced.value.pricingVersion).toBe("2026-12-01");
    }
  });

  it("refuses a scripted config with no script, naming the variable", () => {
    const loaded = loadConfig({ flags: {}, env: { MSA_LLM: "scripted" }, file: null });

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }

    const llm = createLlmFromConfig(loaded.value);

    expect(llm.ok).toBe(false);
    if (!llm.ok) {
      expect(llm.error.code).toBe("E_INPUT_INVALID");
      expect(llm.error.message).toContain("MSA_LLM_SCRIPT");
    }
  });

  it("refuses the openai port with no model key, naming its variable too", () => {
    const loaded = loadConfig({ flags: {}, env: {}, file: null });

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }

    const llm = createLlmFromConfig(loaded.value);

    expect(llm.ok).toBe(false);
    if (!llm.ok) {
      expect(llm.error.code).toBe("E_INPUT_INVALID");
      expect(llm.error.message).toContain("MSA_LLM_API_KEY");
    }
  });

  it("builds the openai port once a key is present, carrying the configured model", async () => {
    const loaded = loadConfig({
      flags: {},
      env: { MSA_LLM_API_KEY: "sk-model", MSA_MODEL: "gpt-4o" },
      file: null,
    });

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }

    let sent = "";
    const llm = createLlmFromConfig(loaded.value, {
      transport: (request) => {
        sent = request.body;

        return Promise.resolve({
          status: 200,
          text: JSON.stringify({
            choices: [{ message: { content: "{}" } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        });
      },
    });

    expect(llm.ok).toBe(true);
    if (!llm.ok) {
      return;
    }

    await llm.value.complete({ messages: [{ role: "user", content: "hi" }] });

    expect(JSON.parse(sent)).toMatchObject({ model: "gpt-4o" });
  });
});
