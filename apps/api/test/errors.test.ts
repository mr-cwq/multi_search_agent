import { describe, expect, it } from "vitest";

import { appError, createMemoryRunStore, createMemoryStepOutputStore } from "@msa/core";

import { buildServer } from "../src/server.js";

describe("http error translation", () => {
  it("maps an AppError to the status and body the registry declares", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    server.get("/fixture/budget", () => {
      throw appError("E_BUDGET_EXCEEDED", "budget exhausted");
    });

    try {
      const response = await server.inject({ method: "GET", url: "/fixture/budget" });

      expect(response.statusCode).toBe(402);
      expect(response.json()).toEqual({ code: "E_BUDGET_EXCEEDED", message: "budget exhausted" });
    } finally {
      await server.close();
    }
  });

  it("turns a validation failure into 400 with the input code", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    server.post(
      "/fixture/validated",
      {
        schema: {
          body: {
            type: "object",
            required: ["question"],
            properties: { question: { type: "string", minLength: 1 } },
          },
        },
      },
      () => ({ accepted: true }),
    );

    try {
      const response = await server.inject({
        method: "POST",
        url: "/fixture/validated",
        payload: {},
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: "E_INPUT_INVALID" });
    } finally {
      await server.close();
    }
  });

  it("keeps a plain error opaque instead of leaking its message", async () => {
    const server = buildServer({ store: createMemoryRunStore(), outputs: createMemoryStepOutputStore() });
    server.get("/fixture/plain", () => {
      throw new Error("connection string postgres://user:secret@host/db");
    });

    try {
      const response = await server.inject({ method: "GET", url: "/fixture/plain" });

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ code: "E_INTERNAL", message: "internal error" });
      expect(response.body).not.toContain("secret");
    } finally {
      await server.close();
    }
  });
});
