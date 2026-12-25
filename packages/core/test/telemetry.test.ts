import assert from "node:assert/strict";
import { createServer } from "node:http";

import { context, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createOtlpExporter,
  loadOtelSdk,
  otlpPayload,
  parseOtlpHeaders,
} from "../src/adapters/telemetry/otel.js";
import { createTelemetry } from "../src/adapters/telemetry/telemetry.js";
import { appError } from "../src/domain/errors.js";
import { err } from "../src/domain/result.js";
import {
  DEFAULT_SERVICE_NAME,
  TELEMETRY_ENDPOINT_VARIABLE,
  TELEMETRY_SERVICE_VARIABLE,
  telemetryConfigOf,
} from "../src/observability/telemetry.js";
import type { TelemetryWarn } from "../src/observability/telemetry.js";
import { attrOf, close, listen, readBody, waitForSpans } from "./support/otlp-collector.js";
import type { OtlpPayload } from "./support/otlp-collector.js";

/**
 * The bypass, seen from outside: what a build with no endpoint loads (nothing),
 * what a build with one produces (four nested spans), and what an unreachable
 * collector costs (one warn, and a run that finished anyway).
 *
 * The in-memory exporter is the independent witness here — the spans are read back
 * out of the SDK, not out of the tracer this file handed in.
 */

// `startActiveSpan` needs a context manager that survives an await; the API's
// default is a no-op, so the suite installs the one the SDK would have installed.
beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});

const ENDPOINT = "http://collector.test:4318";

interface Recorder {
  readonly exporter: InMemorySpanExporter;
  readonly provider: BasicTracerProvider;
  readonly warns: string[];
  readonly telemetry: ReturnType<typeof createTelemetry>;
}

function recordingTelemetry(): Recorder {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });

  const warns: string[] = [];
  const warn: TelemetryWarn = (message) => {
    warns.push(message);
  };

  const telemetry = createTelemetry({
    config: { endpoint: ENDPOINT, serviceName: "suite-service" },
    warn,
    load: () => Promise.resolve({
      tracer: provider.getTracer("suite"),
      shutdown: () => provider.shutdown(),
    }),
  });

  return { exporter, provider, warns, telemetry };
}

describe("the default path", () => {
  it("loads no SDK at all when no endpoint is configured, and still runs the body", async () => {
    let loads = 0;
    const telemetry = createTelemetry({
      config: { endpoint: null, serviceName: DEFAULT_SERVICE_NAME },
      warn: () => {},
      load: (): Promise<never> => {
        loads += 1;

        throw new Error("the loader must not be called");
      },
    });

    await telemetry.start();
    const value = await telemetry.withRun({ runId: "run_1" }, async () =>
      telemetry.withStep({ runId: "run_1", stepId: "step_1", kind: "retrieve" }, () => Promise.resolve(7)),
    );

    expect(value).toBe(7);
    expect(loads).toBe(0);
    expect(telemetry.enabled).toBe(false);
  });

  it("does not load the SDK for a blank endpoint either", () => {
    const config = telemetryConfigOf({ [TELEMETRY_ENDPOINT_VARIABLE]: "   " });
    assert.ok(config.ok);

    expect(config.value.endpoint).toBeNull();
    expect(config.value.serviceName).toBe(DEFAULT_SERVICE_NAME);
  });
});

describe("the configuration", () => {
  it("names the variable and refuses an endpoint that is not a URL", () => {
    const config = telemetryConfigOf({ [TELEMETRY_ENDPOINT_VARIABLE]: "collector.test:4318" });

    expect(config.ok).toBe(false);
    if (!config.ok) {
      expect(config.error.code).toBe("E_INPUT_INVALID");
      expect(config.error.message).toContain(TELEMETRY_ENDPOINT_VARIABLE);
    }
  });

  it("refuses a scheme a collector cannot be dialled on", () => {
    const config = telemetryConfigOf({ [TELEMETRY_ENDPOINT_VARIABLE]: "ftp://collector.test" });

    expect(config.ok).toBe(false);
    if (!config.ok) {
      expect(config.error.code).toBe("E_INPUT_INVALID");
      expect(config.error.message).toContain(TELEMETRY_ENDPOINT_VARIABLE);
    }
  });

  it("defaults the service name and keeps one that was given", () => {
    const given = telemetryConfigOf({
      [TELEMETRY_ENDPOINT_VARIABLE]: ENDPOINT,
      [TELEMETRY_SERVICE_VARIABLE]: "demo-service",
    });
    assert.ok(given.ok);

    expect(given.value).toEqual({ endpoint: `${ENDPOINT}/`, serviceName: "demo-service" });
  });
});

describe("with an endpoint", () => {
  it("nests step under run and llm.call and fetch under step, and marks the failed one", async () => {
    const { telemetry, exporter, provider } = recordingTelemetry();
    await telemetry.start();

    try {
      // A fetch that fails the way the pipeline sees one: a Result, not a throw.
      await telemetry.withRun(
        { runId: "run_1" },
        async () =>
          telemetry.withStep(
            { runId: "run_1", stepId: "step_1", kind: "retrieve" },
            async () => {
              await telemetry.withLlmCall({ stepId: "step_1", model: "test-model" }, () => Promise.resolve("ok"));
              await telemetry.withFetch(
                { target: "https://example.test/a" },
                () => Promise.resolve(err(appError("E_FETCH_TIMEOUT", "no answer"))),
                (ran) => (ran.ok ? { outcome: "succeeded" } : { outcome: "failed", code: ran.error.code }),
              );

              return "done";
            },
            () => ({ outcome: "succeeded" }),
          ),
        () => ({ outcome: "succeeded" }),
      );

      const spans = exporter.getFinishedSpans();
      const byName = (name: string) => spans.filter((span) => span.name === name);
      expect(spans.map((span) => span.name).sort()).toEqual(["fetch", "llm.call", "run", "step"]);

      const [runSpan] = byName("run");
      const [stepSpan] = byName("step");
      const [llmSpan] = byName("llm.call");
      const [fetchSpan] = byName("fetch");
      assert.ok(runSpan && stepSpan && llmSpan && fetchSpan);

      expect(stepSpan.parentSpanContext?.spanId).toBe(runSpan.spanContext().spanId);
      expect(llmSpan.parentSpanContext?.spanId).toBe(stepSpan.spanContext().spanId);
      expect(fetchSpan.parentSpanContext?.spanId).toBe(stepSpan.spanContext().spanId);

      expect(runSpan.attributes["run_id"]).toBe("run_1");
      expect(stepSpan.attributes["kind"]).toBe("retrieve");
      expect(llmSpan.kind).toBe(SpanKind.CLIENT);
      expect(llmSpan.attributes["model"]).toBe("test-model");

      // The fetch's failure is the pipeline's: its `code` is the event's code.
      expect(fetchSpan.status.code).toBe(SpanStatusCode.ERROR);
      expect(fetchSpan.attributes["code"]).toBe("E_FETCH_TIMEOUT");
      expect(fetchSpan.attributes["outcome"]).toBe("failed");
      expect(stepSpan.status.code).toBe(SpanStatusCode.OK);
    } finally {
      await telemetry.shutdown();
      await provider.shutdown();
    }
  });

  it("warns once when the collector refuses every export, and the run still finishes", async () => {
    let attempts = 0;
    const warnMessages: string[] = [];

    // The exporter is built inside the loader, as in production, so the failure
    // callback is the one `createTelemetry` owns — the box that collapses N
    // failed exports into one warn.
    const telemetry = createTelemetry({
      config: { endpoint: ENDPOINT, serviceName: "suite-service" },
      warn: (message) => warnMessages.push(message),
      load: (_config, onExportFailure) => {
        const exporter = createOtlpExporter({
          endpoint: ENDPOINT,
          serviceName: "suite-service",
          onExportFailure: (error) => {
            attempts += 1;
            onExportFailure(error);
          },
          send: () => Promise.reject(new Error("connection refused")),
        });
        const provider = new BasicTracerProvider({
          spanProcessors: [new SimpleSpanProcessor(exporter)],
        });

        return Promise.resolve({
          tracer: provider.getTracer("suite"),
          shutdown: () => provider.shutdown(),
        });
      },
    });
    await telemetry.start();

    try {
      const value = await telemetry.withRun({ runId: "run_1" }, async () => {
        await telemetry.withStep(
          { runId: "run_1", stepId: "step_1", kind: "plan" },
          () => Promise.resolve("ok"),
        );

        return "finished";
      });

      // Two spans were exported; the second box share its failure report with the
      // first, because one dead collector is one fact.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(value).toBe("finished");
      expect(attempts).toBe(2);
      expect(warnMessages.filter((message) => message.startsWith("telemetry export failed"))).toEqual([
        "telemetry export failed; the run continues",
      ]);
    } finally {
      // Shutting the telemetry down shuts the provider it loaded; that is the one
      // owner of the exporter.
      await telemetry.shutdown();
    }
  });
});

describe("the OTLP binding", () => {
  it("reads the SDK's own headers variable and nothing else", () => {
    expect(parseOtlpHeaders("x-key=abc, x-team = core ,broken")).toEqual({
      "x-key": "abc",
      "x-team": "core",
    });
    expect(parseOtlpHeaders(undefined)).toEqual({});
  });

  it("carries the service name and the span's own status, and 64-bit times as strings", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const tracer = provider.getTracer("suite");

    const span = tracer.startSpan("fetch", { attributes: { kind: "fetch", count: 3, slow: true } });
    span.setStatus({ code: SpanStatusCode.ERROR, message: "E_FETCH_TIMEOUT" });
    span.end();

    const payload = otlpPayload(exporter.getFinishedSpans(), "suite-service") as {
      resourceSpans: {
        resource: { attributes: { key: string; value: { stringValue: string } }[] };
        scopeSpans: { spans: Record<string, unknown>[] }[];
      }[];
    };

    expect(payload.resourceSpans[0]?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "suite-service" } },
    ]);

    const [json] = payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? [];
    assert.ok(json);
    expect(typeof json["startTimeUnixNano"]).toBe("string");
    expect(json["status"]).toEqual({ code: SpanStatusCode.ERROR, message: "E_FETCH_TIMEOUT" });
    expect(json["attributes"]).toEqual([
      { key: "kind", value: { stringValue: "fetch" } },
      { key: "count", value: { intValue: "3" } },
      { key: "slow", value: { boolValue: true } },
    ]);

    await provider.shutdown();
  });
});

describe("the SDK the loader actually imports", () => {
  it("traces a run end to end, and a step lands under it", async () => {
    const payloads: OtlpPayload[] = [];
    const server = createServer((req, res) => {
      void readBody(req).then((body) => {
        payloads.push(JSON.parse(body) as OtlpPayload);
        res.writeHead(200);
        res.end();
      });
    });
    const port = await listen(server);

    try {
      const warns: string[] = [];
      const telemetry = createTelemetry({
        config: { endpoint: `http://127.0.0.1:${port}`, serviceName: "multi_search_agent" },
        warn: (message) => {
          warns.push(message);
        },
        load: loadOtelSdk,
      });
      await telemetry.start();

      await telemetry.withRun({ runId: "run_1" }, () =>
        telemetry.withStep({ runId: "run_1", stepId: "step_1", kind: "plan" }, () =>
          Promise.resolve(1),
        ),
      );

      const spans = await waitForSpans(payloads, 2);
      const runSpan = spans.find((span) => span.name === "run");
      const stepSpan = spans.find((span) => span.name === "step");
      expect(runSpan).toBeDefined();
      expect(stepSpan).toBeDefined();
      expect(stepSpan?.parentSpanId).toBe(runSpan?.spanId);
      expect(attrOf(payloads[0] as OtlpPayload, "service.name")?.stringValue).toBe(
        "multi_search_agent",
      );
      expect(warns).toEqual([]);

      await telemetry.shutdown();
    } finally {
      await close(server);
      // `provider.register()` installs the SDK's own context manager over the
      // suite's; put the suite's back so this describe does not decide whether
      // the others nest.
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    }
  });
});

afterAll(() => {
  context.disable();
});
