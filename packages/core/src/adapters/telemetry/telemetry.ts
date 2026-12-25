import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import type { Attributes, Span } from "@opentelemetry/api";

import type { TelemetryBackend, TelemetryOptions } from "../../observability/telemetry.js";
import type {
  FetchSpanInfo,
  LlmCallSpanInfo,
  RunSpanInfo,
  SpanDescription,
  StepSpanInfo,
  Telemetry,
} from "../../ports/telemetry.js";

/**
 * Tracing as a bypass: a tracer that either forwards to an OpenTelemetry SDK or
 * calls straight through.
 *
 * **A trace never decides anything.** A span that cannot be exported is a warn and
 * a run that carries on; the log decides the status. That is the whole reason the
 * `with*` wrappers return the body's value rather than a `Result`: telemetry
 * failure has no failure mode to return.
 *
 * **Export failures collapse to one warn.** An unreachable collector fails every
 * export, and one warn per span would turn a dead collector into a log flood — the
 * failure is a property of the endpoint, not of the span.
 *
 * It holds its own `Tracer` reference rather than calling `trace.getTracer` at each
 * span, so a process that configured nothing gets the identity path and never
 * touches the global provider another library may have registered.
 */

const SPAN_NAMES = {
  run: "run",
  step: "step",
  llmCall: "llm.call",
  fetch: "fetch",
} as const;

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createTelemetry(options: TelemetryOptions): Telemetry {
  let backend: TelemetryBackend | null = null;
  let started = false;
  let warned = false;

  const onExportFailure = (error: unknown): void => {
    if (warned) {
      return;
    }
    warned = true;
    options.warn("telemetry export failed; the run continues", { reason: reasonOf(error) });
  };

  async function spanOf<T>(
    name: string,
    kind: SpanKind,
    attributes: Attributes,
    fn: () => Promise<T>,
    describe: SpanDescription<T> | undefined,
  ): Promise<T> {
    const current = backend;
    if (current === null) {
      return fn();
    }

    return current.tracer.startActiveSpan(
      name,
      { kind, attributes },
      async (span: Span) => {
        try {
          const value = await fn();
          const facts = describe?.(value) ?? {};
          if (facts.outcome !== undefined) {
            span.setAttribute("outcome", facts.outcome);
          }
          // A runner may report `failed` while the pipeline keeps going, so the
          // status follows the outcome as well as a returned error code.
          const failed = facts.code !== undefined || facts.outcome === "failed";
          if (failed) {
            const code = facts.code ?? "failed";
            if (facts.code !== undefined) {
              span.setAttribute("code", facts.code);
            }
            span.setStatus({ code: SpanStatusCode.ERROR, message: code });
          } else {
            span.setStatus({ code: SpanStatusCode.OK });
          }

          return value;
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: reasonOf(error) });
          throw error;
        } finally {
          span.end();
        }
      },
    );
  }

  return {
    get enabled(): boolean {
      return options.config.endpoint !== null;
    },

    async start(): Promise<void> {
      if (started) {
        return;
      }
      started = true;

      const endpoint = options.config.endpoint;
      if (endpoint === null) {
        return;
      }

      const load = options.load;
      if (load === undefined) {
        options.warn("telemetry was configured without a loader; spans go nowhere", {
          variable: "MSA_OTEL_ENDPOINT",
        });

        return;
      }

      try {
        backend = await load({ endpoint, serviceName: options.config.serviceName }, onExportFailure);
      } catch (error) {
        // A missing SDK is a packaging mistake, not a reason to refuse the run:
        // the trace is a bypass, so its absence is a warn like any other.
        options.warn("telemetry could not be loaded; the run continues untraced", {
          reason: reasonOf(error),
        });
      }
    },

    async shutdown(): Promise<void> {
      const loaded = backend;
      backend = null;
      if (loaded !== null) {
        await loaded.shutdown();
      }
    },

    withRun: (info: RunSpanInfo, fn, describe) =>
      spanOf(SPAN_NAMES.run, SpanKind.INTERNAL, { run_id: info.runId }, fn, describe),

    withStep: (info: StepSpanInfo, fn, describe) =>
      spanOf(
        SPAN_NAMES.step,
        SpanKind.INTERNAL,
        { run_id: info.runId, step_id: info.stepId, kind: info.kind },
        fn,
        describe,
      ),

    withLlmCall: (info: LlmCallSpanInfo, fn, describe) =>
      spanOf(
        SPAN_NAMES.llmCall,
        SpanKind.CLIENT,
        {
          kind: "llm.call",
          model: info.model,
          ...(info.stepId === undefined || info.stepId === "" ? {} : { step_id: info.stepId }),
        },
        fn,
        describe,
      ),

    withFetch: (info: FetchSpanInfo, fn, describe) =>
      spanOf(SPAN_NAMES.fetch, SpanKind.CLIENT, { kind: "fetch", target: info.target }, fn, describe),
  };
}
