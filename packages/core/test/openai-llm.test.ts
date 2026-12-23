import { describe, expect, it } from "vitest";

import { createOpenAiLlmPort } from "../src/adapters/llm/openai.js";
import type { LlmHttpRequest, LlmHttpResponse } from "../src/adapters/llm/openai.js";

const BASE_URL = "https://llm.example.test/v1";

interface Seen {
  readonly requests: LlmHttpRequest[];
}

function port(answer: (request: LlmHttpRequest) => Promise<LlmHttpResponse>): {
  port: ReturnType<typeof createOpenAiLlmPort>;
  seen: Seen;
} {
  const seen: Seen = { requests: [] };

  return {
    port: createOpenAiLlmPort({
      apiKey: "sk-llm-test",
      baseUrl: BASE_URL,
      model: "gpt-4o-mini",
      transport: (request) => {
        seen.requests.push(request);

        return answer(request);
      },
    }),
    seen,
  };
}

function ask(port: ReturnType<typeof createOpenAiLlmPort>) {
  return port.complete({ messages: [{ role: "user", content: "plan this" }] });
}

const GOOD = {
  choices: [{ message: { role: "assistant", content: "{\"queries\":[]}" } }],
  usage: { prompt_tokens: 120, completion_tokens: 34 },
};

describe("the openai model adapter", () => {
  it("sends the conversation and reports the tokens the provider counted", async () => {
    const { port: llm, seen } = port(() => Promise.resolve({ status: 200, text: JSON.stringify(GOOD) }));

    const outcome = await ask(llm);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.text).toBe("{\"queries\":[]}");
      expect(outcome.value.tokens).toEqual({ inputTokens: 120, outputTokens: 34 });
    }

    const request = seen.requests[0];
    expect(request?.url).toBe(`${BASE_URL}/chat/completions`);
    expect(request?.headers["authorization"]).toBe("Bearer sk-llm-test");
    expect(JSON.parse(request?.body ?? "{}")).toMatchObject({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "plan this" }],
    });
  });

  it("maps a rate limit to the retryable code instead of a generic failure", async () => {
    const { port: llm } = port(() => Promise.resolve({ status: 429, text: "{\"error\":\"slow down\"}" }));

    const outcome = await ask(llm);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_LLM_RATE_LIMIT");
    }
  });

  it("maps a call that never answered to a timeout", async () => {
    const { port: llm } = port(() => Promise.reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })));

    const outcome = await ask(llm);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_LLM_TIMEOUT");
    }
  });

  it("stops a call in flight when the run is cancelled, and says cancelled rather than timed out", async () => {
    const controller = new AbortController();
    const { port: llm } = port(
      (request) =>
        new Promise((_resolve, reject) => {
          // A provider that accepted the request and then went quiet.
          request.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
          });
        }),
    );

    const started = Date.now();
    const pending = llm.complete({
      messages: [{ role: "user", content: "plan this" }],
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort();
    }, 10);

    const outcome = await pending;

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_CANCELLED");
      expect(outcome.error.details?.["reason"]).toBe("cancelled");
    }
  });

  it("maps an upstream 5xx to a timeout, because the model did not answer", async () => {
    const { port: llm } = port(() => Promise.resolve({ status: 503, text: "{" }));

    const outcome = await ask(llm);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_LLM_TIMEOUT");
      expect(outcome.error.details?.["status"]).toBe("503");
    }
  });

  it("maps a body that is not the envelope to a schema failure", async () => {
    const { port: llm } = port(() => Promise.resolve({ status: 200, text: "<html>gateway</html>" }));

    const outcome = await ask(llm);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_LLM_SCHEMA");
    }
  });

  it("refuses a completion it cannot count, rather than pricing it at zero", async () => {
    const withoutUsage = { choices: GOOD.choices };
    const { port: llm } = port(() => Promise.resolve({ status: 200, text: JSON.stringify(withoutUsage) }));

    const outcome = await ask(llm);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_LLM_SCHEMA");
      expect(outcome.error.message).toContain("usage");
    }
  });

  it("reports a rejected key as input, because retrying it only costs money", async () => {
    const { port: llm } = port(() => Promise.resolve({ status: 401, text: "{\"error\":\"bad key\"}" }));

    const outcome = await ask(llm);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe("E_INPUT_INVALID");
      expect(outcome.error.details?.["status"]).toBe("401");
    }
  });
});
