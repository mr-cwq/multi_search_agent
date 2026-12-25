import type { Tracer } from "@opentelemetry/api";

import { appError } from "../domain/errors.js";
import type { AppError } from "../domain/errors.js";
import { err, ok } from "../domain/result.js";
import type { Result } from "../domain/result.js";

/**
 * What tracing is configured to do, and the loader contract that decides whether
 * any SDK exists at all.
 *
 * This file is the config half: two variables, one URL check, and the shape of the
 * thing that would build a real tracer. The tracer itself is in
 * `adapters/telemetry/telemetry.ts` because it wraps the run, and this layer may
 * not depend on the ports it wraps (ADR-0003 keeps observability below them).
 *
 * **Nothing here imports the SDK.** The only static import is a type. The SDK and
 * its exporter arrive through a `TelemetryLoader` that the composition root
 * supplies, and that loader is only called when an endpoint is configured — which
 * is what makes "the default path loads zero SDK bytes" a property of the wiring
 * rather than of a promise.
 */

/** The only variable this build adds; headers stay with the SDK's own conventions. */
export const TELEMETRY_ENDPOINT_VARIABLE = "MSA_OTEL_ENDPOINT";

/** The name a trace is filed under; the service's name, not the run's. */
export const TELEMETRY_SERVICE_VARIABLE = "MSA_OTEL_SERVICE_NAME";

export const DEFAULT_SERVICE_NAME = "multi_search_agent";

export interface TelemetryConfig {
  /** `null` is the default and means "no tracing": nothing is loaded, nothing sent. */
  readonly endpoint: string | null;
  readonly serviceName: string;
}

/**
 * Reads the two variables, and refuses an endpoint that is not a URL at config
 * time rather than at the first span.
 *
 * An operator who typed the endpoint wrong should learn it when the process
 * starts, not an hour later when they wonder why the trace is empty. The value is
 * not quoted back in the message: an endpoint can carry a token in its userinfo,
 * and this message goes to a log.
 */
export function telemetryConfigOf(
  env: Readonly<Record<string, string | undefined>>,
): Result<TelemetryConfig, AppError> {
  const rawEndpoint = (env[TELEMETRY_ENDPOINT_VARIABLE] ?? "").trim();
  const rawService = (env[TELEMETRY_SERVICE_VARIABLE] ?? "").trim();
  const serviceName = rawService === "" ? DEFAULT_SERVICE_NAME : rawService;

  if (rawEndpoint === "") {
    return ok({ endpoint: null, serviceName });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return err(
      appError(
        "E_INPUT_INVALID",
        `${TELEMETRY_ENDPOINT_VARIABLE} must be an absolute http(s) URL, and the value set is not a URL`,
        { variable: TELEMETRY_ENDPOINT_VARIABLE },
      ),
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return err(
      appError(
        "E_INPUT_INVALID",
        `${TELEMETRY_ENDPOINT_VARIABLE} must be an absolute http(s) URL, and the value set names ${parsed.protocol}`,
        { variable: TELEMETRY_ENDPOINT_VARIABLE },
      ),
    );
  }

  return ok({ endpoint: parsed.href, serviceName });
}

/** What a loader hands back: a tracer, and the way to flush what it holds. */
export interface TelemetryBackend {
  readonly tracer: Tracer;
  shutdown(): Promise<void>;
}

/**
 * Loads the SDK, once, when an endpoint asks for it.
 *
 * The loader is a parameter rather than an import so that this module never names
 * the SDK, and so a suite can hand in a tracer that records into memory instead of
 * a collector. It receives the export-failure callback because the exporter it
 * builds is the thing that will fail.
 */
export type TelemetryLoader = (
  config: { readonly endpoint: string; readonly serviceName: string },
  onExportFailure: (error: unknown) => void,
) => Promise<TelemetryBackend>;

export type TelemetryWarn = (message: string, fields?: Readonly<Record<string, unknown>>) => void;

export interface TelemetryOptions {
  readonly config: TelemetryConfig;
  /** Where an export failure is reported; the CLI passes its logger's warn. */
  readonly warn: TelemetryWarn;
  readonly load?: TelemetryLoader;
}

