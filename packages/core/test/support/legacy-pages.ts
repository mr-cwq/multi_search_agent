/**
 * Pages written in encodings Node can only decode, not encode: GBK, Shift_JIS
 * and Big5 have no encoder in the standard library, so the bytes are literals.
 *
 * Each sentence was encoded once by the platform's code page (936, 932, 950)
 * and round-tripped back to the same text before being pasted here. The
 * contract cases assert the decoded text, so a byte transcribed wrongly fails
 * the suite instead of quietly changing what the test means.
 */

function ascii(text: string): readonly number[] {
  return [...text].map((character) => character.charCodeAt(0));
}

function page(meta: string, sentence: readonly number[]): Uint8Array {
  return Uint8Array.from([
    ...ascii("<html><head>"),
    ...ascii(meta),
    ...ascii("</head><body><p>"),
    ...sentence,
    ...ascii("</p></body></html>"),
  ]);
}

/** 季度营收增长百分之四十二。 */
const GBK = [
  0xbc, 0xbe, 0xb6, 0xc8, 0xd3, 0xaa, 0xca, 0xd5, 0xd4, 0xf6, 0xb3, 0xa4, 0xb0, 0xd9, 0xb7, 0xd6,
  0xd6, 0xae, 0xcb, 0xc4, 0xca, 0xae, 0xb6, 0xfe, 0xa1, 0xa3,
];

/** 第4四半期の売上は42パーセント増加した。 */
const SHIFT_JIS = [
  0x91, 0xe6, 0x34, 0x8e, 0x6c, 0x94, 0xbc, 0x8a, 0xfa, 0x82, 0xcc, 0x94, 0x84, 0x8f, 0xe3, 0x82,
  0xcd, 0x34, 0x32, 0x83, 0x70, 0x81, 0x5b, 0x83, 0x5a, 0x83, 0x93, 0x83, 0x67, 0x91, 0x9d, 0x89,
  0xc1, 0x82, 0xb5, 0x82, 0xbd, 0x81, 0x42,
];

/** 本季營收成長百分之四十二。 */
const BIG5 = [
  0xa5, 0xbb, 0xa9, 0x75, 0xc0, 0xe7, 0xa6, 0xac, 0xa6, 0xa8, 0xaa, 0xf8, 0xa6, 0xca, 0xa4, 0xc0,
  0xa4, 0xa7, 0xa5, 0x7c, 0xa4, 0x51, 0xa4, 0x47, 0xa1, 0x43,
];

export const GBK_PAGE = page('<meta charset="gbk">', GBK);
export const SHIFT_JIS_PAGE = page('<meta charset="shift_jis">', SHIFT_JIS);
export const BIG5_PAGE = page('<meta charset="big5">', BIG5);

/** Declares an encoding no decoder knows, and is otherwise plain utf-8. */
export const BOGUS_CHARSET_PAGE = Uint8Array.from([
  ...ascii('<html><head><meta charset="x-nobody-uses-this"></head><body><p>'),
  ...ascii("A page that names an encoding nobody has."),
  ...ascii("</p></body></html>"),
]);
