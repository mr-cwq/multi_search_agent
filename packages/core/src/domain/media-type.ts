/**
 * What the `Content-Type` header says, and whether it is something the fetcher
 * is willing to turn into a Document.
 *
 * The whitelist is short on purpose: the extractor reads prose, so a PDF or an
 * image is not a failure to work around but a `Fetch Skip` to record. Both the
 * decision and the list live here, so adding a type is one reviewed line rather
 * than a new branch somewhere downstream.
 */

export interface MediaType {
  /** `type/subtype`, lower-cased: `text/html`. */
  readonly essence: string;
  /** The `charset` parameter as declared, lower-cased, or null when absent. */
  readonly charset: string | null;
}

export const FETCHABLE_MEDIA_TYPES: readonly string[] = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
];

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).trim();
  }

  return value;
}

/**
 * `text/html; charset=GBK` → `{ essence: "text/html", charset: "gbk" }`.
 *
 * A value that has no `type/subtype` shape is null rather than a default: a
 * response that does not say what it is must not be guessed at.
 */
export function parseMediaType(value: string | null | undefined): MediaType | null {
  if (value === null || value === undefined) {
    return null;
  }

  const [head = "", ...parameters] = value.split(";");
  const essence = head.trim().toLowerCase();
  const slash = essence.indexOf("/");

  if (slash <= 0 || slash === essence.length - 1 || /\s/u.test(essence)) {
    return null;
  }

  let charset: string | null = null;

  for (const parameter of parameters) {
    const separator = parameter.indexOf("=");

    if (separator === -1) {
      continue;
    }

    const name = parameter.slice(0, separator).trim().toLowerCase();

    if (name !== "charset") {
      continue;
    }

    const declared = unquote(parameter.slice(separator + 1).trim()).toLowerCase();

    charset = declared === "" ? null : declared;
  }

  return { essence, charset };
}

export function isFetchable(essence: string): boolean {
  return FETCHABLE_MEDIA_TYPES.includes(essence);
}
