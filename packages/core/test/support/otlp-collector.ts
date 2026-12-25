import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A collector that speaks just enough OTLP/HTTP JSON to be a witness.
 *
 * The exporter's real dependency is a socket, so the suites that prove the
 * transport and the suites that prove the wiring share this much: read the body,
 * find the spans, find the resource attributes. Nothing here knows about spans
 * the build produces — it only knows where OTLP puts them.
 */

export interface OtlpValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}

export interface OtlpAttribute {
  key: string;
  value: OtlpValue;
}

export interface OtlpSpan {
  name: string;
  spanId: string;
  parentSpanId?: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

export interface OtlpPayload {
  resourceSpans: {
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: { scope: { name: string }; spans: OtlpSpan[] }[];
  }[];
}

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

/** Start on an ephemeral port and say which one. */
export async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  return (server.address() as AddressInfo).port;
}

export async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    });
  });
}

export function spansOf(payload: OtlpPayload): OtlpSpan[] {
  return payload.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans),
  );
}

/** Resource attributes first (where `service.name` lives), then the spans' own. */
export function attrOf(payload: OtlpPayload, key: string): OtlpValue | undefined {
  for (const resource of payload.resourceSpans) {
    const onResource = resource.resource.attributes.find((attribute) => attribute.key === key);
    if (onResource !== undefined) {
      return onResource.value;
    }
    for (const scope of resource.scopeSpans) {
      for (const span of scope.spans) {
        const found = span.attributes.find((attribute) => attribute.key === key);
        if (found !== undefined) {
          return found.value;
        }
      }
    }
  }

  return undefined;
}

/** Wait until the collector has seen `atLeast` spans; the export is not awaited. */
export async function waitForSpans(
  payloads: readonly OtlpPayload[],
  atLeast: number,
  timeoutMs = 5_000,
): Promise<OtlpSpan[]> {
  const deadline = Date.now() + timeoutMs;
  while (payloads.flatMap(spansOf).length < atLeast && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  return payloads.flatMap(spansOf);
}
