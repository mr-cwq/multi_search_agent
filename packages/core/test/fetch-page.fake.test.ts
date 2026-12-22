import type { FetchHarness } from "./support/fetch-contract.js";
import { BIG5_PAGE, BOGUS_CHARSET_PAGE, GBK_PAGE, SHIFT_JIS_PAGE } from "./support/legacy-pages.js";
import { createFakeFetchPort } from "./support/fake-fetch-port.js";
import type { Script } from "./support/fake-fetch-port.js";
import {
  FIXTURE,
  HUGE_DECODED_BYTES,
  SENTENCES,
  describeFetchContract,
} from "./support/fetch-contract.js";

/**
 * The contract against a script: no sockets, no clock, no DNS. Whatever these
 * cases cannot catch — a real decompressor, a real deadline, a socket that has
 * to be released — the local site's cases catch.
 */

const CHUNK_BYTES = 64 * 1024;
const LINE = "The quarterly figure is 42 cents per share. ";

function ascii(text: string): readonly number[] {
  return [...text].map((character) => character.charCodeAt(0));
}

function page(text: string): Uint8Array {
  return Uint8Array.from([
    ...ascii("<html><body><p>"),
    ...ascii(text),
    ...ascii("</p></body></html>"),
  ]);
}

/** One 64 KB chunk of prose, repeated until it passes the decoded size. */
function bomb(): { chunk: Uint8Array; times: number } {
  const chunk = Uint8Array.from([...ascii(LINE.repeat(Math.ceil(CHUNK_BYTES / LINE.length)))].slice(0, CHUNK_BYTES));

  return { chunk, times: Math.ceil(HUGE_DECODED_BYTES / CHUNK_BYTES) };
}

const HUGE = bomb();

const SCRIPTS: Readonly<Record<string, Script>> = {
  [FIXTURE.page]: { kind: "page", mediaType: "text/html; charset=utf-8", chunks: [page(SENTENCES.page)] },
  [FIXTURE.huge]: {
    kind: "repeat",
    mediaType: "text/html; charset=utf-8",
    chunk: HUGE.chunk,
    times: HUGE.times,
  },
  [FIXTURE.pdf]: { kind: "page", mediaType: "application/pdf", chunks: [Uint8Array.from(ascii("%PDF-1.7"))] },
  [FIXTURE.noType]: { kind: "page", mediaType: null, chunks: [page(SENTENCES.page)] },
  [FIXTURE.gbk]: { kind: "page", mediaType: "text/html", chunks: [GBK_PAGE] },
  [FIXTURE.shiftJis]: { kind: "page", mediaType: "text/html", chunks: [SHIFT_JIS_PAGE] },
  [FIXTURE.big5]: { kind: "page", mediaType: "text/html", chunks: [BIG5_PAGE] },
  [FIXTURE.bogusCharset]: { kind: "page", mediaType: "text/html", chunks: [BOGUS_CHARSET_PAGE] },
  [FIXTURE.missing]: {
    kind: "page",
    mediaType: "text/html; charset=utf-8",
    chunks: [page("not found")],
    status: 404,
  },
  [FIXTURE.slow]: { kind: "hang" },
};

function createHarness(): FetchHarness {
  const port = createFakeFetchPort(SCRIPTS);

  return {
    port,
    target: (path) => ({
      url: `https://fixture.test${path}`,
      scheme: "https",
      host: "fixture.test",
      port: 443,
      addresses: ["93.184.216.34"],
    }),
    pulled: () => port.pulled(),
    discarded: () => port.discarded(),
    close: () => Promise.resolve(),
  };
}

describeFetchContract("scripted fake", createHarness);
