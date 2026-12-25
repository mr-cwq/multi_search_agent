import { request } from "undici";
import type { Dispatcher } from "undici";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";

import type { TelemetryBackend } from "../../observability/telemetry.js";

/**
 * The real tracer, kept in the adapters and loaded on demand.
 *
 * Two things are deliberate here. The SDK is imported with `import()` inside the
 * loader, so a build with no endpoint never evaluates a line of it; and the
 * exporter is ours — twenty lines of OTLP/HTTP JSON over the same `undici` the
 * fetcher already uses — rather than the official one, whose protobuf runtime is a
 * second serializer and a second dependency for a payload this code already knows
 * how to write.
 *
 * Headers come from `OTEL_EXPORTER_OTLP_HEADERS`, the name the SDK itself reads:
 * this repository adds no new variable and carries no secret, which is the ticket's
 * constraint, kept by not inventing anything.
 */

/** The SDK's own convention for static headers; we read it, we do not add one. */
export const OTLP_HEADERS_VARIABLE = "OTEL_EXPORTER_OTLP_HEADERS";

/** The OTLP/HTTP path a trace is posted to. */
const TRACES_PATH = "/v1/traces";

function tracesUrl(endpoint: string): string {
  const trimmed = endpoint.replace(/\/+$/, "");

  return trimmed.endsWith(TRACES_PATH) ? trimmed : `${trimmed}${TRACES_PATH}`;
}

/** `key=value,key2=value2`, as the SDK documents; anything malformed is skipped. */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of (raw ?? "").split(",")) {
    const at = pair.indexOf("=");
    if (at <= 0) {
      continue;
    }
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    if (name !== "") {
      headers[name] = value;
    }
  }

  return headers;
}

/** OTLP/JSON carries 64-bit integers as strings, because JSON numbers are doubles. */
function nanos(time: [number, number]): string {
  return (BigInt(time[0]) * 1_000_000_000n + BigInt(time[1])).toString();
}

type AttributeValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

function attributeValue(value: unknown): AttributeValue {
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "boolean") {
    return { boolValue: value };
  }

  return { stringValue: typeof value === "string" ? value : JSON.stringify(value) };
}

function attributesOf(attributes: ReadableSpan["attributes"]): { key: string; value: AttributeValue }[] {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: attributeValue(value) }));
}

/** One span, in the shape the collector's JSON binding expects. */
export function spanToJson(span: ReadableSpan, scopeName: string): Record<string, unknown> {
  const parent = span.parentSpanContext;

  return {
    traceId: span.spanContext().traceId,
    spanId: span.spanContext().spanId,
    ...(parent === undefined ? {} : { parentSpanId: parent.spanId }),
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: nanos(span.startTime),
    endTimeUnixNano: nanos(span.endTime),
    attributes: attributesOf(span.attributes),
    status: {
      code: span.status.code,
      ...(span.status.message === undefined ? {} : { message: span.status.message }),
    },
    scope: { name: scopeName },
  };
}

/** The request body: one resource, one scope, every span the processor handed over. */
export function otlpPayload(
  spans: readonly ReadableSpan[],
  serviceName: string,
  scopeName = "multi_search_agent",
): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: serviceName } }],
        },
        scopeSpans: [{ scope: { name: scopeName }, spans: spans.map((span) => spanToJson(span, scopeName)) }],
      },
    ],
  };
}

export interface OtlpExporterOptions {
  readonly endpoint: string;
  readonly serviceName: string;
  /** One warn per process, decided by the caller; this only says "it failed". */
  readonly onExportFailure: (error: unknown) => void;
  readonly headers?: Readonly<Record<string, string>>;
  /** The transport, injectable so a suite can fail it on purpose. */
  readonly send?: (url: string, body: string, headers: Record<string, string>) => Promise<number>;
}

/** The SDK's `ExportResultCode`: 0 is success, 1 is failure. Spelled out to avoid importing the enum. */
const EXPORT_FAILED = 1;

async function postJson(
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<number> {
  const response: Dispatcher.ResponseData = await request(url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body,
  });
  await response.body.dump();

  return response.statusCode;
}

export function createOtlpExporter(options: OtlpExporterOptions): SpanExporter {
  const url = tracesUrl(options.endpoint);
  const headers = options.headers ?? {};
  const send = options.send ?? postJson;

  return {
    export(spans, resultCallback) {
      const body = JSON.stringify(otlpPayload(spans, options.serviceName));

      void send(url, body, headers).then(
        (status) => {
          if (status >= 400) {
            const error = new Error(`the collector answered ${String(status)}`);
            options.onExportFailure(error);
            resultCallback({ code: EXPORT_FAILED, error });
          } else {
            resultCallback({ code: 0 });
          }
        },
        (error: unknown) => {
          options.onExportFailure(error);
          resultCallback({
            code: EXPORT_FAILED,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        },
      );
    },

    shutdown: () => Promise.resolve(),

    forceFlush: () => Promise.resolve(),
  };
}

/**
 * The loader the composition root hands to `createTelemetry`: the first place an
 * SDK module is named, and it is named inside an `import()`.
 */
export async function loadOtelSdk(
  config: { readonly endpoint: string; readonly serviceName: string },
  onExportFailure: (error: unknown) => void,
): Promise<TelemetryBackend> {
  const [sdk, resources, base] = await Promise.all([
    import("@opentelemetry/sdk-trace-node"),
    import("@opentelemetry/resources"),
    import("@opentelemetry/sdk-trace-base"),
  ]);

  const provider = new sdk.NodeTracerProvider({
    resource: resources.resourceFromAttributes({ "service.name": config.serviceName }),
    spanProcessors: [
      new base.SimpleSpanProcessor(
        createOtlpExporter({
          endpoint: config.endpoint,
          serviceName: config.serviceName,
          onExportFailure,
          headers: parseOtlpHeaders(process.env[OTLP_HEADERS_VARIABLE]),
        }),
      ),
    ],
  });

  // Registers the provider as the process's, which is also what installs the
  // async-context manager: without it a step's span would not see a run's.
  provider.register();

  return {
    tracer: provider.getTracer("multi_search_agent"),
    shutdown: () => provider.shutdown(),
  };
}
