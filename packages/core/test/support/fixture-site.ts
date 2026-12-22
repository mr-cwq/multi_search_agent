import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createGzip } from "node:zlib";

import { FIXTURE, HUGE_DECODED_BYTES, SENTENCES } from "./fetch-contract.js";
import { BIG5_PAGE, BOGUS_CHARSET_PAGE, GBK_PAGE, SHIFT_JIS_PAGE } from "./legacy-pages.js";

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
  close(): Promise<void>;
}

const LINE = `${SENTENCES.page} `;

function html(text: string): string {
  return `<html><body><p>${text}</p></body></html>`;
}

function bytes(page: Uint8Array): Buffer {
  return Buffer.from(page);
}

export async function startFixtureSite(): Promise<FixtureSite> {
  let written = 0;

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

    switch (path) {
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
      case FIXTURE.slow:
        serveSlow(response);

        return;
      case FIXTURE.missing:
        // A page-shaped apology: only the status says it is not a document.
        response.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        response.end(html("not found"));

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

  return {
    port: address.port,
    written: () => written,
    close: () =>
      new Promise<void>((resolve) => {
        // The slow route holds a connection open on purpose.
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
