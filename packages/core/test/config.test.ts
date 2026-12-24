import { describe, expect, it } from "vitest";

import { CONFIG_DEFAULTS, DEFAULT_BRAVE_ENDPOINT, loadConfig, maskSecrets, searchEndpointOf } from "../src/index.js";

type Sources = {
  readonly flags?: Record<string, string>;
  readonly env?: Record<string, string>;
  readonly file?: { readonly path: string; readonly text: string } | null;
};

function load(sources: Sources) {
  return loadConfig({
    flags: sources.flags ?? {},
    env: sources.env ?? {},
    file: sources.file ?? null,
  });
}

function fileWith(body: Record<string, unknown>): { path: string; text: string } {
  return { path: "msa.config.json", text: JSON.stringify(body) };
}

describe("config precedence", () => {
  it("falls back to the documented defaults when nothing supplies a value", () => {
    const loaded = load({});

    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.model).toBe(CONFIG_DEFAULTS.model);
      expect(loaded.value.logLevel).toBe(CONFIG_DEFAULTS.logLevel);
      expect(loaded.value.budgetUsd).toBe(CONFIG_DEFAULTS.budgetUsd);
      expect(loaded.value.apiKey).toBeNull();
    }
  });

  it("resolves one key as flag > env > file > default", () => {
    const file = fileWith({ configVersion: 1, model: "from-file" });

    const all = load({ flags: { model: "from-flag" }, env: { MSA_MODEL: "from-env" }, file });
    const noFlag = load({ env: { MSA_MODEL: "from-env" }, file });
    const fileOnly = load({ file });
    const none = load({});

    expect(all.ok && all.value.model).toBe("from-flag");
    expect(noFlag.ok && noFlag.value.model).toBe("from-env");
    expect(fileOnly.ok && fileOnly.value.model).toBe("from-file");
    expect(none.ok && none.value.model).toBe(CONFIG_DEFAULTS.model);
  });

  it("reads numbers from every source without trusting their shape", () => {
    const fromFlag = load({ flags: { "budget-usd": "0.75" } });
    const fromEnv = load({ env: { MSA_BUDGET_USD: "1.5" } });
    const fromFile = load({ file: fileWith({ configVersion: 1, budgetUsd: 0.2 }) });

    expect(fromFlag.ok && fromFlag.value.budgetUsd).toBe(0.75);
    expect(fromEnv.ok && fromEnv.value.budgetUsd).toBe(1.5);
    expect(fromFile.ok && fromFile.value.budgetUsd).toBe(0.2);
  });

  it("rejects a number that is not a number, naming the key", () => {
    const loaded = load({ flags: { "budget-usd": "cheap" } });

    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.code).toBe("E_INPUT_INVALID_VALUE");
      expect(loaded.error.message).toContain("budgetUsd");
    }
  });
});

describe("secrets only ever come from the environment", () => {
  it("takes the key from the environment when it is there", () => {
    const loaded = load({ env: { MSA_API_KEY: "sk-live-1234" } });

    expect(loaded.ok && loaded.value.apiKey).toBe("sk-live-1234");
  });

  it("ignores a key written into the config file", () => {
    const loaded = load({ file: fileWith({ configVersion: 1, apiKey: "sk-from-file" }) });

    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.apiKey).toBeNull();
    }
  });

  it("ignores a key passed as a flag, because flags end up in shell history", () => {
    const loaded = load({ flags: { apiKey: "sk-from-flag" } });

    expect(loaded.ok && loaded.value.apiKey).toBeNull();
  });
});

describe("choosing the model port", () => {
  it("defaults to the networked one and takes the file's choice", () => {
    const none = load({});
    const fromFile = load({ file: fileWith({ configVersion: 1, llm: "scripted" }) });

    expect(none.ok && none.value.llm).toBe("openai");
    expect(fromFile.ok && fromFile.value.llm).toBe("scripted");
  });

  it("lets the environment override the file, because a replay is a per-process decision", () => {
    const loaded = load({
      env: { MSA_LLM: "scripted" },
      file: fileWith({ configVersion: 1, llm: "openai" }),
    });

    expect(loaded.ok && loaded.value.llm).toBe("scripted");
  });

  it("refuses a kind it does not implement instead of falling back", () => {
    const loaded = load({ env: { MSA_LLM: "ollama" } });

    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.code).toBe("E_INPUT_INVALID_VALUE");
      expect(loaded.error.message).toContain("llm");
    }
  });

  it("takes the script path and the model key from the environment only", () => {
    const loaded = load({
      env: { MSA_LLM_SCRIPT: "/tmp/script.json", MSA_LLM_API_KEY: "sk-model-1234" },
      file: fileWith({ configVersion: 1 }),
    });

    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.llmScript).toBe("/tmp/script.json");
      expect(loaded.value.llmApiKey).toBe("sk-model-1234");
    }
  });

  it("takes the search endpoint from the environment, and defaults to the provider's own", () => {
    // A proxy in front of the provider is a deployment shape the port already
    // allows; which one a process dials is a per-process decision, like the script.
    const pointed = load({ env: { MSA_SEARCH_ENDPOINT: "http://127.0.0.1:9/res/v1/web/search" } });
    expect(pointed.ok).toBe(true);
    if (pointed.ok) {
      expect(pointed.value.searchEndpoint).toBe("http://127.0.0.1:9/res/v1/web/search");
      expect(searchEndpointOf(pointed.value)).toBe("http://127.0.0.1:9/res/v1/web/search");
    }

    const plain = load({ env: {} });
    expect(plain.ok).toBe(true);
    if (plain.ok) {
      expect(plain.value.searchEndpoint).toBeNull();
      expect(searchEndpointOf(plain.value)).toBe(DEFAULT_BRAVE_ENDPOINT);
    }
  });
});

describe("what a masked config prints", () => {
  it("masks both secrets and leaves nothing else out", () => {
    const loaded = load({ env: { MSA_API_KEY: "sk-search", MSA_LLM_API_KEY: "sk-model" } });

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) {
      return;
    }

    const shown = maskSecrets(loaded.value);

    expect(shown.apiKey).toBe("***");
    expect(shown.llmApiKey).toBe("***");
    expect(JSON.stringify(shown)).not.toContain("sk-search");
    expect(JSON.stringify(shown)).not.toContain("sk-model");
  });
});

describe("config file failures", () => {
  it("names the missing required key", () => {
    const loaded = load({ file: fileWith({ model: "gpt-x" }) });

    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.code).toBe("E_INPUT_INVALID");
      expect(loaded.error.message).toContain("configVersion");
    }
  });

  it("reports the file name with a line and a column for broken JSON", () => {
    const broken = { path: "msa.config.json", text: '{\n  "configVersion": 1,\n  "model": ,\n}' };
    const loaded = load({ file: broken });

    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.code).toBe("E_INPUT_INVALID");
      expect(loaded.error.message).toContain("msa.config.json");
      expect(loaded.error.message).toContain("line 3");
      expect(loaded.error.message).toContain("column");
    }
  });

  it("refuses a key the config schema does not know, naming it", () => {
    const loaded = load({ file: fileWith({ configVersion: 1, modle: "typo" }) });

    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.message).toContain("modle");
    }
  });
});

describe("pricing overrides in the config file", () => {
  it("restates a unit price the price list already carries", () => {
    const loaded = load({
      file: fileWith({
        configVersion: 1,
        pricing: { "gpt-4o-mini": { inputMicroUsdPer1kTokens: 300 } },
      }),
    });

    expect(loaded.ok, loaded.ok ? "" : `${loaded.error.code}: ${loaded.error.message}`).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.pricing).toEqual({ "gpt-4o-mini": { inputMicroUsdPer1kTokens: 300 } });
    }
  });

  it("carries no override when the file has none", () => {
    const loaded = load({ file: fileWith({ configVersion: 1 }) });

    expect(loaded.ok && loaded.value.pricing).toEqual({});
  });
});

describe("a price a config file may not state", () => {
  it("refuses a model the price list does not carry, at load rather than at settlement", () => {
    const loaded = load({
      file: fileWith({
        configVersion: 1,
        pricing: { "gpt-5-nano": { inputMicroUsdPer1kTokens: 1 } },
      }),
    });

    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.code).toBe("E_INPUT_INVALID_VALUE");
      expect(loaded.error.message).toContain("gpt-5-nano");
    }
  });
});