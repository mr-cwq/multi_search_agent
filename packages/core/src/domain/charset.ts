/**
 * Which character encoding a page is in.
 *
 * The order is the one browsers use, and it matters: a byte order mark is
 * evidence, a header is a claim, and `<meta>` is the page describing itself
 * when nobody else did. Only the first kilobyte is read — a charset declared
 * after that is not where a document declares itself, and reading further would
 * mean decoding bytes with an encoding we have not chosen yet.
 *
 * The result is a WHATWG encoding label, not a final decision: whether the
 * platform can actually decode it is answered by whoever builds the decoder.
 */

const HEAD_WINDOW = 1024;
const DEFAULT_CHARSET = "utf-8";

const BOMS: readonly (readonly [readonly number[], string])[] = [
  [[0xef, 0xbb, 0xbf], "utf-8"],
  [[0xff, 0xfe], "utf-16le"],
  [[0xfe, 0xff], "utf-16be"],
];

/** The attributes are ASCII, so the byte window can be read as one char per byte. */
function latin1(bytes: Uint8Array): string {
  let text = "";

  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }

  return text;
}

function markOf(head: Uint8Array): string | null {
  for (const [mark, label] of BOMS) {
    if (mark.every((byte, index) => head[index] === byte)) {
      return label;
    }
  }

  return null;
}

const META_CHARSET = /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([a-z0-9][a-z0-9_:.+-]*)/iu;
const META_EQUIV =
  /<meta\b[^>]*?\bhttp-equiv\s*=\s*["']?\s*content-type\b[^>]*?\bcontent\s*=\s*["'][^"']*?\bcharset\s*=\s*([a-z0-9][a-z0-9_:.+-]*)/iu;

function declaredInMarkup(head: Uint8Array): string | null {
  const window = latin1(head.subarray(0, HEAD_WINDOW));
  const found = META_CHARSET.exec(window) ?? META_EQUIV.exec(window);
  const label = found?.[1];

  return label === undefined ? null : label.toLowerCase();
}

/**
 * The label to decode with: mark, then header, then the page's own `<meta>`,
 * then utf-8. An empty header value is the same as no header.
 */
export function sniffCharset(head: Uint8Array, declared: string | null): string {
  const mark = markOf(head);

  if (mark !== null) {
    return mark;
  }

  const header = declared?.trim().toLowerCase() ?? "";

  if (header !== "") {
    return header;
  }

  return declaredInMarkup(head) ?? DEFAULT_CHARSET;
}
