import { createServer } from "node:http";

import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";

import { createOtlpExporter } from "../src/adapters/telemetry/otel.js";
import { attrOf, close, listen, readBody, spansOf } from "./support/otlp-collector.js";
import type { OtlpPayload } from "./support/otlp-collector.js";

/**
 * The exporter against a real socket.
 *
 * `telemetry.test.ts` keeps the SDK out of the picture on purpose: the default path
 * must never load it, and its in-memory exporter proves the wiring without opening
 * a port. This file is the transport half — the collector that answers, the one
 * that refuses, and the one that is not there at all. A fake `send` proves the
 * wiring; only a socket proves `undici`, the path and the JSON on the wire.
 */

/** A span shaped like the processor's, with every attribute type the payload writes. */
function readableSpan(): ReadableSpan {
  return {
    name: "fetch",
    kind: 2,
    spanContext: () => ({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      traceFlags: 1,
    }),
    parentSpanContext: {
      traceId: "a".repeat(32),
      spanId: "c".repeat(16),
      traceFlags: 1,
    },
    startTime: [1_700_000_000, 500_000_000],
    endTime: [1_700_000_001, 0],
    attributes: { run_id: "run_1", count: 3, ratio: 1.5, ok: true },
    status: { code: 2, message: "E_FETCH_TIMEOUT" },
  } as unknown as ReadableSpan;
}

function exportOnce(
  exporter: ReturnType<typeof createOtlpExporter>,
): Promise<{ code: number; error?: Error }> {
  return new Promise((resolve) => {
    exporter.export([readableSpan()], (result) => {
      resolve(result);
    });
  });
}

describe("the OTLP/HTTP JSON exporter", () => {
  it("posts one JSON body to /v1/traces with the caller's headers", async () => {
    const paths: string[] = [];
    const types: string[] = [];
    const scopes: string[] = [];
    const bodies: string[] = [];

    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      types.push(req.headers["content-type"] ?? "");
      scopes.push((req.headers["x-scope"] as string | undefined) ?? "");
      void readBody(req).then((body) => {
        bodies.push(body);
        res.writeHead(200);
        res.end();
      });
    });
    const port = await listen(server);

    try {
      let failures = 0;
      const exporter = createOtlpExporter({
        // A collector URL that already names the path is not appended to twice.
        endpoint: `http://127.0.0.1:${port}/v1/traces`,
        serviceName: "suite-service",
        headers: { "x-scope": "suite" },
        onExportFailure: () => {
          failures += 1;
        },
      });

      const first = await exportOnce(exporter);
      expect(first.code).toBe(0);
      expect(failures).toBe(0);
      expect(paths).toEqual(["/v1/traces"]);
      expect(types[0] ?? "").toContain("application/json");
      expect(scopes).toEqual(["suite"]);

      const payload = JSON.parse(bodies[0] ?? "{}") as OtlpPayload;
      expect(attrOf(payload, "service.name")?.stringValue).toBe("suite-service");
      expect(spansOf(payload)[0]?.name).toBe("fetch");

      // Every attribute type the payload has a branch for, on the wire.
      expect(attrOf(payload, "count")?.intValue).toBe("3");
      expect(attrOf(payload, "ratio")?.doubleValue).toBe(1.5);
      expect(attrOf(payload, "ok")?.boolValue).toBe(true);
      expect(attrOf(payload, "run_id")?.stringValue).toBe("run_1");
      expect(spansOf(payload)[0]?.parentSpanId).toBe("c".repeat(16));

      // A second export through the same exporter reuses the open connection.
      const again = await exportOnce(exporter);
      expect(again.code).toBe(0);
      expect(paths.length).toBe(2);
    } finally {
      await close(server);
    }
  });

  it("reports an answered-but-refused export instead of throwing", async () => {
    const server = createServer((req, res) => {
      void readBody(req).then(() => {
        res.writeHead(503);
        res.end("collector is down");
      });
    });
    const port = await listen(server);

    try {
      const failures: unknown[] = [];
      const exporter = createOtlpExporter({
        endpoint: `http://127.0.0.1:${port}`,
        serviceName: "suite-service",
        onExportFailure: (error) => {
          failures.push(error);
        },
      });

      const result = await exportOnce(exporter);
      expect(result.code).toBe(1);
      expect(result.error?.message).toContain("503");
      expect(failures.length).toBe(1);

      // The exporter's own lifecycle promises never reject: shutdown is not a
      // place to discover a dead collector.
      await expect(exporter.shutdown()).resolves.toBeUndefined();
      await expect(Promise.resolve(exporter.forceFlush?.())).resolves.toBeUndefined();
    } finally {
      await close(server);
    }
  });

  it("reports a collector that cannot be reached at all", async () => {
    const failures: unknown[] = [];
    const exporter = createOtlpExporter({
      // Nothing listens on port 1; the connection is refused, not answered.
      endpoint: "http://127.0.0.1:1",
      serviceName: "suite-service",
      onExportFailure: (error) => {
        failures.push(error);
      },
    });

    const result = await exportOnce(exporter);
    expect(result.code).toBe(1);
    expect(failures.length).toBe(1);
  });
});
