/**
 * A page whose bytes and whose declaration disagree: GBK sentences served as
 * `utf-8`, which is what a misconfigured server actually does.
 *
 * The sentence is repeated so the decoded result is long enough to pass the
 * "is this an article" length gate — otherwise the page would be refused for
 * being short, and the case would prove nothing about encoding.
 */

function ascii(text: string): readonly number[] {
  return [...text].map((character) => character.charCodeAt(0));
}

/** 季度营收增长百分之四十二。 encoded by code page 936. */
const GBK_SENTENCE = [
  0xbc, 0xbe, 0xb6, 0xc8, 0xd3, 0xaa, 0xca, 0xd5, 0xd4, 0xf6, 0xb3, 0xa4, 0xb0, 0xd9, 0xb7, 0xd6,
  0xd6, 0xae, 0xcb, 0xc4, 0xca, 0xae, 0xb6, 0xfe, 0xa1, 0xa3,
];

const REPEATS = 40;

const sentence = Array.from({ length: REPEATS }, () => GBK_SENTENCE).flat();

export const MOJIBAKE_PAGE = Uint8Array.from([
  ...ascii('<html><head><title>Quarterly report</title></head><body><article><h1>Quarterly report</h1><p>'),
  ...sentence,
  ...ascii("</p><p>"),
  ...sentence,
  ...ascii("</p></article></body></html>"),
]);
