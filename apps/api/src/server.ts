import Fastify, { type FastifyInstance } from "fastify";

export function buildServer(): FastifyInstance {
  const server = Fastify({ logger: false });

  server.get("/healthz", () => ({ status: "ok" }));

  return server;
}
