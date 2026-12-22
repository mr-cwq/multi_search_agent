import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { sniffCharset } from "../src/domain/charset.js";

/** ASCII-only helper: the fixture pages are written byte by byte, not encoded. */
function ascii(text: string): Uint8Array {
  return Uint8Array.from([...text].map((character) => character.charCodeAt(0)));
}

describe("sniffCharset", () => {
  it("lets a byte order mark override what the header claims", () => {
    assert.equal(sniffCharset(ascii("<p>hi</p>"), "gbk"), "gbk", "control: no mark, header wins");
    assert.equal(sniffCharset(Uint8Array.from([0xef, 0xbb, 0xbf, 0x61]), "gbk"), "utf-8");
    assert.equal(sniffCharset(Uint8Array.from([0xff, 0xfe, 0x61, 0x00]), null), "utf-16le");
    assert.equal(sniffCharset(Uint8Array.from([0xfe, 0xff, 0x00, 0x61]), null), "utf-16be");
  });

  it("believes the header when there is no mark", () => {
    assert.equal(sniffCharset(ascii("<p>hi</p>"), "Shift_JIS"), "shift_jis");
  });

  it("finds the meta charset the header left out", () => {
    assert.equal(sniffCharset(ascii('<meta charset="gbk"><p>hi'), null), "gbk");
    assert.equal(sniffCharset(ascii("<meta charset='big5'>"), null), "big5");
    assert.equal(sniffCharset(ascii("<META CHARSET=GBK>"), null), "gbk");
  });

  it("finds the charset in the http-equiv form", () => {
    assert.equal(
      sniffCharset(ascii('<meta http-equiv="Content-Type" content="text/html; charset=shift_jis">'), null),
      "shift_jis",
    );
  });

  it("stops looking after the first kilobyte, where a document declares itself", () => {
    const late = ascii(`${" ".repeat(1024)}<meta charset="gbk">`);

    assert.equal(sniffCharset(late, null), "utf-8", "a charset declared past the window is not used");
  });

  it("defaults to utf-8 when nothing says otherwise", () => {
    assert.equal(sniffCharset(ascii("<p>hi</p>"), null), "utf-8");
    assert.equal(sniffCharset(new Uint8Array(), null), "utf-8");
    assert.equal(sniffCharset(new Uint8Array(), ""), "utf-8");
  });
});
