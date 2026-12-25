import Fastify, { type FastifyInstance } from "fastify";

import {
  APP_VERSION,
  MetricsRegistry,
  PROMETHEUS_CONTENT_TYPE,
  collectMetrics,
  createSystemClock,
  httpStatusFor,
  isAppError,
  registerMetricFamilies,
} from "@msa/core";
import type { Clock, RunStore, StepOutputStore } from "@msa/core";

import { registerRunRoutes } from "./routes/runs.js";
import { registerMetricsJsonRoutes } from "./routes/metrics-json.js";
import { registerUi } from "./ui.js";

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
  /** Defaults to the system clock; a test passes a fake so a stream costs no seconds. */
  readonly clock?: Clock;
  /** How often a silent stream beats, and how often it looks at the log. */
  readonly watch?: { readonly heartbeatMs?: number; readonly pollMs?: number };
  /**
   * Where `vite build` left the shell and its hashed assets. Optional, and absent
   * means "no web face": a process started without a build should serve the API it
   * was asked for, not a mount point whose every response is a failure.
   */
  readonly uiRoot?: string;
  /** Told when `uiRoot` is set but has no shell, so the process can say so once. */
  readonly onUiMissing?: (root: string) => void;
}

export function buildServer(options: ServerOptions): FastifyInstance {
  const clock = options.clock ?? createSystemClock();
  const watch = options.watch ?? {};
  const build = { version: APP_VERSION, node: process.version };

  // A registration mistake is a startup failure, not a scrape that 500s forever:
  // the probe uses one throwaway registry to prove the families can be registered,
  // and spends nothing else (the scrape itself re-reads the store every time).
  registerMetricFamilies(new MetricsRegistry());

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

  /**
   * The scrape is derived from the logs at the moment it is asked for, not kept
   * in this process: a number with no dimension is a fold over events, and a
   * process-wide counter would answer "what has this server seen" instead of
   * "what do these runs say" (ADR-0023). `msa metrics` renders the same fold, and
   * a test holds the two bodies to the same bytes.
   */
  server.get("/metrics", (_request, reply) => {
    const collected = collectMetrics({ source: options.store, build });

    if (!collected.ok) {
      return reply.code(httpStatusFor(collected.error.code)).send({
        code: collected.error.code,
        message: collected.error.message,
      });
    }

    return reply.type(PROMETHEUS_CONTENT_TYPE).send(collected.value.render());
  });

  // The JSON face of the same fold (ADR-0028). Registered before the web prefix's
  // wildcard for the same reason the API routes are: a static path must be answered by
  // the route that owns it, and it is here rather than inside `registerUi` because the
  // JSON face must answer even when no web build was shipped.
  registerMetricsJsonRoutes(server, { store: options.store });

  registerRunRoutes(server, {
    store: options.store,
    outputs: options.outputs,
    clock,
    ...(watch.heartbeatMs === undefined ? {} : { heartbeatMs: watch.heartbeatMs }),
    ...(watch.pollMs === undefined ? {} : { pollMs: watch.pollMs }),
  });

  // After the API routes, and that order is not cosmetic: the web face is a prefix
  // with a wildcard under it, and registering it first would give it a chance to
  // answer a path that belongs to the API.
  if (options.uiRoot !== undefined) {
    registerUi(server, {
      root: options.uiRoot,
      ...(options.onUiMissing === undefined ? {} : { onMissing: options.onUiMissing }),
    });
  }

  return server;
}
