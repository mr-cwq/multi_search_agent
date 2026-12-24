import { describe, expect, it } from "vitest";

import { createMemoryRunStore, createMemoryStepOutputStore } from "@msa/core";

import { buildServer } from "../src/server.js";

describe("GET /healthz", () => {
  it("answers 200 with the ok contract", async () => {
    const app = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    try {
      const response = await app.inject({ method: "GET", url: "/healthz" });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.json()).toEqual({ status: "ok" });
    } finally {
      await app.close();
    }
  });
});
