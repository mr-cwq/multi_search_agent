import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createGzip } from "node:zlib";

import { FIXTURE, HUGE_DECODED_BYTES, SENTENCES } from "./fetch-contract.js";
import { BIG5_PAGE, BOGUS_CHARSET_PAGE, GBK_PAGE, SHIFT_JIS_PAGE } from "./legacy-pages.js";
import { PAGE_BYTES } from "./page-fixtures.js";
import { RETRIEVAL_PAGES } from "./retrieval-pages.js";

/**
 * A local site, on a loopback port, serving the fixtures the contract cases
 * need: a normal page, an oversized gzip bomb, a PDF, a response with no
 * content type, three pages in legacy encodings, and a server that dribbles
 * forever.
 *
 * It exists so the port's contract is proven against a real socket, a real
 * decompressor and a real clock — the scripted fake cannot prove any of those.
 * The address guard is not exercised here: these targets point at loopback on
 * purpose, and refusing that is `address.test.ts`'s job.
 */

export interface FixtureSite {
  readonly port: number;
  /** Plain-text bytes pushed into the compressor for the oversized page. */
  written(): number;
  /** One entry per request, in arrival order. */
  requests(): readonly SeenRequest[];
  /** Responses whose connection the client closed. */
  closed(): number;
  /** The most requests the site ever had open at once. */
  peak(): { readonly total: number; readonly byHost: Readonly<Record<string, number>> };
  /** What this host's /robots.txt says; unset hosts answer 404. */
  setRobots(host: string, body: string): void;
  /** This host's /robots.txt redirects instead of answering. */
  redirectRobots(host: string, location: string): void;
  close(): Promise<void>;
}

export interface SeenRequest {
  readonly path: string;
  readonly host: string;
  readonly userAgent: string;
  /** When the request arrived, in epoch milliseconds. */
  readonly at: number;
}

/** The redirect routes, each one a way a page can try to take the fetcher somewhere else. */
export const JUMPS = {
  metadata: "/jump/metadata",
  loopback: "/jump/loopback",
  local: "/jump/local",
  file: "/jump/file",
  cross: "/jump/cross",
  self: "/jump/self",
} as const;

const LINE = `${SENTENCES.page} `;

/** Every page the site serves from a file: the ingest fixtures and the retrieval ones. */
const SERVED: ReadonlyMap<string, Buffer> = new Map([...PAGE_BYTES, ...RETRIEVAL_PAGES]);

function html(text: string): string {
  return `<html><body><p>${text}</p></body></html>`;
}

function bytes(page: Uint8Array): Buffer {
  return Buffer.from(page);
}

export async function startFixtureSite(): Promise<FixtureSite> {
  let written = 0;
  let closedCount = 0;
  let port = 0;
  const seen: SeenRequest[] = [];
  const robots = new Map<string, string>();
  const robotsJumps = new Map<string, string>();

  let open = 0;
  let peakTotal = 0;
  const openPerHost = new Map<string, number>();
  const peakPerHost = new Map<string, number>();

  const redirect = (response: ServerResponse, location: string): void => {
    response.writeHead(302, { location });
    response.end();
  };

  const serveHuge = (response: ServerResponse): void => {
    const gzip = createGzip();

    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-encoding": "gzip",
    });

    gzip.on("error", () => {
      // The reader went away mid-stream, which is the point of the case.
    });
    gzip.pipe(response);
    response.on("close", () => gzip.destroy());

    const pump = (): void => {
      while (written < HUGE_DECODED_BYTES) {
        if (response.destroyed || gzip.destroyed) {
          return;
        }

        written += LINE.length;

        if (!gzip.write(LINE)) {
          gzip.once("drain", pump);

          return;
        }
      }

      gzip.end();
    };

    pump();
  };

  const serveSlow = (response: ServerResponse): void => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.write("<html><body><p>");

    const ticker = setInterval(() => {
      if (!response.destroyed) {
        response.write(" ");
      }
    }, 40);

    response.on("close", () => clearInterval(ticker));
  };

  const route = (request: IncomingMessage, response: ServerResponse): void => {
    const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;

    const host = request.headers.host ?? "";
    const at = Date.now();

    seen.push({ path, host, userAgent: request.headers["user-agent"] ?? "", at });

    open += 1;
    peakTotal = Math.max(peakTotal, open);
    openPerHost.set(host, (openPerHost.get(host) ?? 0) + 1);
    peakPerHost.set(host, Math.max(peakPerHost.get(host) ?? 0, openPerHost.get(host) ?? 0));

    response.on("close", () => {
      closedCount += 1;
      open -= 1;
      openPerHost.set(host, (openPerHost.get(host) ?? 1) - 1);
    });

    // The ingest and retrieval fixtures are files, not code: their HTML is read
    // from `test/fixtures/…` so that what a case asserts about a page sits next
    // to the page. Anything not in the map falls through to the switch.
    const page = SERVED.get(path);

    if (page !== undefined) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(page);

      return;
    }

    switch (path) {
      case "/robots.txt": {
        const jump = robotsJumps.get(host);

        if (jump !== undefined) {
          redirect(response, jump);

          return;
        }

        const body = robots.get(host);

        if (body === undefined) {
          response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          response.end("no robots.txt here");

          return;
        }

        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        response.end(body);

        return;
      }
      case FIXTURE.page:
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end(html(SENTENCES.page));

        return;
      case FIXTURE.huge:
        serveHuge(response);

        return;
      case FIXTURE.pdf:
        response.writeHead(200, { "content-type": "application/pdf" });
        response.end("%PDF-1.7\n% not a page\n");

        return;
      case FIXTURE.noType:
        response.writeHead(200);
        response.end(html(SENTENCES.page));

        return;
      case FIXTURE.gbk:
        response.writeHead(200, { "content-type": "text/html" });
        response.end(bytes(GBK_PAGE));

        return;
      case FIXTURE.shiftJis:
        response.writeHead(200, { "content-type": "text/html" });
        response.end(bytes(SHIFT_JIS_PAGE));

        return;
      case FIXTURE.big5:
        response.writeHead(200, { "content-type": "text/html" });
        response.end(bytes(BIG5_PAGE));

        return;
      case FIXTURE.bogusCharset:
        response.writeHead(200, { "content-type": "text/html" });
        response.end(bytes(BOGUS_CHARSET_PAGE));

        return;
      case FIXTURE.zstd:
        // Compressed with something this stack never promised to undo.
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "zstd",
        });
        response.end(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x58, 0x00, 0x00]));

        return;
      case FIXTURE.slow:
        serveSlow(response);

        return;
      case FIXTURE.missing:
        // A page-shaped apology: only the status says it is not a document.
        response.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        response.end(html("not found"));

        return;
      case JUMPS.metadata:
        redirect(response, "http://169.254.169.254/latest/meta-data/");

        return;
      case JUMPS.loopback:
        redirect(response, "http://127.0.0.1:8080/admin");

        return;
      case JUMPS.local:
        redirect(response, "http://127.0.0.1/");

        return;
      case JUMPS.file:
        redirect(response, "file:///C:/Windows/win.ini");

        return;
      case JUMPS.cross:
        // A second host on the same socket, so the host switch is observable
        // without a second machine.
        redirect(response, `http://second.test:${String(port)}${FIXTURE.page}`);

        return;
      case JUMPS.self:
        redirect(response, JUMPS.self);

        return;
      default:
        response.writeHead(404);
        response.end("no such fixture");
    }
  };

  const server = createServer(route);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();

  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("the fixture site did not get a port");
  }

  port = address.port;

  return {
    port,
    written: () => written,
    requests: () => [...seen],
    closed: () => closedCount,
    peak: () => ({
      total: peakTotal,
      byHost: Object.fromEntries(peakPerHost),
    }),
    setRobots: (host: string, body: string) => {
      robots.set(host, body);
    },
    redirectRobots: (host: string, location: string) => {
      robotsJumps.set(host, location);
    },
    close: () =>
      new Promise<void>((resolve) => {
        // The slow route holds a connection open on purpose.
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
