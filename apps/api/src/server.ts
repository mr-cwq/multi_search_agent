import Fastify, { type FastifyInstance } from "fastify";

import {
  APP_VERSION,
  MetricsRegistry,
  PROMETHEUS_CONTENT_TYPE,
  createSystemClock,
  httpStatusFor,
  isAppError,
  registerBuildInfo,
} from "@msa/core";
import type { Clock, RunStore, StepOutputStore } from "@msa/core";

import { registerRunRoutes } from "./routes/runs.js";

/** Fastify marks schema failures with a `validation` array; nothing else does. */
function isValidationFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("validation" in error)) {
    return false;
  }

  return error.validation !== undefined;
}

export interface ServerOptions {
  /**
   * Required, not defaulted: an API that quietly opens its own store would answer
   * questions about a database nobody is writing to, and the mistake would look
   * exactly like a run that produced nothing.
   */
  readonly store: RunStore;
  /**
   * The side table where reports live. Required for the same reason as `store`:
   * a route that served a report out of its own copy of the file could disagree
   * with the run log it read a line earlier.
   */
  readonly outputs: StepOutputStore;
  /**
   * Defaults to a fresh registry. Passing one in is how a test shows that a
   * duplicate family fails the start instead of quietly overwriting it.
   */
  readonly metrics?: MetricsRegistry;
  /** Defaults to the system clock; a test passes a fake so a stream costs no seconds. */
  readonly clock?: Clock;
  /** How often a silent stream beats, and how often it looks at the log. */
  readonly watch?: { readonly heartbeatMs?: number; readonly pollMs?: number };
}

export function buildServer(options: ServerOptions): FastifyInstance {
  const metrics = options.metrics ?? new MetricsRegistry();
  const clock = options.clock ?? createSystemClock();
  const watch = options.watch ?? {};
  // Registration happens at start on purpose: a clash must fail here, not on the
  // first scrape.
  registerBuildInfo(metrics, { version: APP_VERSION, node: process.version });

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

  server.get("/metrics", (_request, reply) =>
    reply.type(PROMETHEUS_CONTENT_TYPE).send(metrics.render()),
  );

  registerRunRoutes(server, {
    store: options.store,
    outputs: options.outputs,
    clock,
    ...(watch.heartbeatMs === undefined ? {} : { heartbeatMs: watch.heartbeatMs }),
    ...(watch.pollMs === undefined ? {} : { pollMs: watch.pollMs }),
  });

  return server;
}
