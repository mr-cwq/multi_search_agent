import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { budgetHogEntries, createScriptedLlmPort } from "../src/adapters/llm/scripted.js";
import { MODEL_PRICES, priceUsage, pricingOf } from "../src/domain/pricing.js";
import type { PricingTable } from "../src/domain/pricing.js";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "msa-script-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const TURN = { text: "first answer", usage: { inputTokens: 10, outputTokens: 20 } };
const NEXT = { text: "second answer", usage: { inputTokens: 11, outputTokens: 21 } };

async function seed(entries: readonly unknown[], cursor?: number): Promise<string> {
  const path = join(workspace, "llm.json");
  const body = cursor === undefined ? entries : { version: 1, cursor, entries };

  await writeFile(path, JSON.stringify(body), "utf8");

  return path;
}

async function readScript(path: string): Promise<{ cursor: number; entries: readonly unknown[] }> {
  return JSON.parse(await readFile(path, "utf8")) as { cursor: number; entries: readonly unknown[] };
}

function ask(port: ReturnType<typeof createScriptedLlmPort>) {
  return port.complete({ messages: [{ role: "user", content: "anything" }] });
}

describe("the scripted model", () => {
  it("answers in the order the script lists, and writes the cursor to the script file", async () => {
    const path = await seed([TURN, NEXT]);
    const port = createScriptedLlmPort({ path });

    const first = await ask(port);
    const second = await ask(port);

    expect(first.ok && first.value.text).toBe("first answer");
    expect(second.ok && second.value.text).toBe("second answer");
    expect(first.ok && first.value.tokens).toEqual({ inputTokens: 10, outputTokens: 20 });

    // The file is the consumption log (ADR-0015): a process killed right now
    // leaves behind the number of turns it really spent.
    const script = await readScript(path);
    expect(script.cursor).toBe(2);
    expect(script.entries).toHaveLength(2);
  });

  it("refuses to answer past the end of the script instead of returning an empty turn", async () => {
    const path = await seed([TURN]);
    const port = createScriptedLlmPort({ path });

    expect((await ask(port)).ok).toBe(true);
    const third = await ask(port);

    expect(third.ok).toBe(false);
    if (!third.ok) {
      expect(third.error.code).toBe("E_INTERNAL");
      expect(third.error.message).toContain("exhausted");
    }
    expect((await readScript(path)).cursor).toBe(1);
  });

  it("accepts a bare array, the shape an author writes, and records the cursor on first use", async () => {
    const path = await seed([TURN, NEXT]);

    const first = await ask(createScriptedLlmPort({ path }));

    expect(first.ok).toBe(true);
    const script = await readScript(path);
    expect(script.cursor).toBe(1);
    expect(script.entries).toHaveLength(2);
  });

  it("keeps the cursor on disk, so a second port continues where the first stopped", async () => {
    const path = await seed([TURN, NEXT]);

    const before = await ask(createScriptedLlmPort({ path }));
    // A new port over the same file stands in for a resumed process.
    const after = await ask(createScriptedLlmPort({ path }));

    expect(before.ok && before.value.text).toBe("first answer");
    expect(after.ok && after.value.text).toBe("second answer");
  });

  it("names the script when the file is not the shape it promises", async () => {
    const path = join(workspace, "bad.json");
    await writeFile(path, JSON.stringify({ entries: [{ usage: { inputTokens: 1, outputTokens: 1 } }] }), "utf8");

    const outcome = await ask(createScriptedLlmPort({ path }));

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_INPUT_INVALID");
      expect(outcome.error.message).toContain("bad.json");
    }
  });
});

describe("the budget hog variant", () => {
  function tableFor(model: string): PricingTable {
    const table = pricingOf({});

    expect(table.ok).toBe(true);
    if (!table.ok) {
      throw table.error;
    }

    expect(MODEL_PRICES[model]).toBeDefined();

    return table.value;
  }

  it("builds turns whose usages price to exactly the budget, not approximately", () => {
    const budgetMicroUsd = 300_000;
    const entries = budgetHogEntries(budgetMicroUsd, "gpt-4o-mini", 2);

    expect(entries.ok).toBe(true);
    if (!entries.ok) {
      return;
    }

    const table = tableFor("gpt-4o-mini");
    const prices = entries.value.map((entry) => {
      const priced = priceUsage(table, "gpt-4o-mini", entry.tokens);

      expect(priced.ok).toBe(true);

      return priced.ok ? priced.value.usage.microUsd : -1;
    });

    expect(prices).toEqual([150_000, 150_000]);
    expect(prices.reduce((sum, micro) => sum + micro, 0)).toBe(budgetMicroUsd);
  });

  it("refuses a budget it cannot split into whole micro dollars", () => {
    const entries = budgetHogEntries(7, "gpt-4o-mini", 2);

    expect(entries.ok).toBe(false);
    if (!entries.ok) {
      expect(entries.error.code).toBe("E_INPUT_INVALID_VALUE");
    }
  });

  it("refuses a share that no whole token count lands on", () => {
    // gpt-4o's output price is 10_000 micro per 1000 tokens, so a token count
    // prices only in multiples of 10. Three micro dollars per turn is not one of
    // them, and the helper says so instead of rounding and calling it exact.
    const entries = budgetHogEntries(6, "gpt-4o", 2);

    expect(entries.ok).toBe(false);
    if (!entries.ok) {
      expect(entries.error.code).toBe("E_INPUT_INVALID_VALUE");
    }
  });
});
