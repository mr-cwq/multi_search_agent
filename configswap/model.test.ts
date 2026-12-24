import { describe, expect, it } from "vitest";

import { CONFIG_DEFAULTS, CONFIG_FIELDS, createLlmFromConfig } from "@msa/core";

/**
 * The config-swap step of `gate:s4`, on its first day.
 *
 * Half the promise is already kept: which model a run talks to is `config.model`
 * plus `config.baseUrl`, and the factory reads them, so swapping models is a
 * config edit rather than a source edit. The other half — swapping the search
 * source — is S4-09's work, and lands here as a second case.
 *
 * What this file refuses to do is dial: a wiring decision is visible without a
 * socket, and a case that needed the network would be a case CI cannot run.
 */
describe("what a config edit can already change", () => {
  it("takes the model from config, and refuses for the same reason whatever the name", () => {
    const first = createLlmFromConfig({ ...CONFIG_DEFAULTS, model: "gpt-4o-mini", llmApiKey: null });
    const second = createLlmFromConfig({ ...CONFIG_DEFAULTS, model: "some-other-model", llmApiKey: null });

    expect(first.ok).toBe(false);
    expect(second.ok).toBe(false);

    // Same code, same variable: the refusal is about the missing secret, not about
    // the model name — which is what "swapping models is a config edit" means.
    if (!first.ok && !second.ok) {
      expect(first.error.code).toBe("E_INPUT_INVALID");
      expect(second.error.code).toBe(first.error.code);
      expect(first.error.message).toContain("MSA_LLM_API_KEY");
      expect(second.error.message).toContain("MSA_LLM_API_KEY");
    }
  });

  it("keeps model and base URL in the fields a config file may set", () => {
    expect(CONFIG_FIELDS).toContain("model");
    expect(CONFIG_FIELDS).toContain("baseUrl");
    expect(CONFIG_DEFAULTS.llm).toBe("openai");
  });
});
