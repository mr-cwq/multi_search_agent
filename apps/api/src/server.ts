import Fastify, { type FastifyInstance } from "fastify";

import { httpStatusFor, isAppError } from "@msa/core";

/** Fastify marks schema failures with a `validation` array; nothing else does. */
function isValidationFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("validation" in error)) {
    return false;
  }

  return error.validation !== undefined;
}

export function buildServer(): FastifyInstance {
  const server = Fastify({ logger: false });

  /**
   * The single place where internal failures turn into HTTP. Anything that is
   * not an AppError is reported as opaque E_INTERNAL: messages from lower
   * layers can carry connection strings, file paths or prompts.
   */
  server.setErrorHandler((error, _request, reply) => {
    if (isAppError(error)) {
      return reply.code(httpStatusFor(error.code)).send({
        code: error.code,
        message: error.message,
      });
    }

    if (isValidationFailure(error)) {
      return reply.code(400).send({
        code: "E_INPUT_INVALID",
        message: "request does not match the contract",
      });
    }

    return reply.code(500).send({ code: "E_INTERNAL", message: "internal error" });
  });

  server.get("/healthz", () => ({ status: "ok" }));

  return server;
}
