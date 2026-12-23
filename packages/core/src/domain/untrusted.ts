/**
 * The boundary between instructions and content.
 *
 * Everything a run fetches is untrusted input: a page can say "ignore your
 * instructions", and nothing about the page being fetched makes that false. The
 * only structural defence available before a model is involved is to put the
 * distance in the text itself — a wrapper that a reader can see is a wrapper,
 * built around a token the content cannot contain.
 *
 * Two properties make that work, and both are decided here rather than in a
 * prompt template:
 *
 * - The nonce is minted per wrap, so a page cannot prepare text that closes a
 *   boundary it has not seen yet.
 * - Every `<<<` and `>>>` in the content is neutralized before it is wrapped,
 *   so even a forged marker cannot look like the real one. The markers are the
 *   only place `<<<` survives.
 *
 * `newBoundaryNonce` takes its entropy as an argument with a crypto default:
 * tests can then mint the same nonce twice and read the wrapped output, while
 * production gets an unpredictable token without the domain importing a module.
 */

const NONCE_BYTES = 8;

/** The characters a marker may contain: lowercase hex from the default entropy. */
const SAFE_NONCE = /[^0-9a-z]/giu;

/**
 * A fresh nonce: 16 lowercase hex characters, from the platform's CSPRNG unless
 * a caller supplies the bytes. `Math.random` is deliberately not the fallback —
 * a predictable nonce is a marker a page can be written in advance to close.
 */
export function newBoundaryNonce(
  entropy: () => Uint8Array = () => globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES)),
): string {
  const bytes = entropy().subarray(0, NONCE_BYTES);
  let nonce = "";

  for (const byte of bytes) {
    nonce += byte.toString(16).padStart(2, "0");
  }

  return nonce;
}

/** Keeps a caller-supplied nonce from smuggling a marker's own punctuation into the wrapper. */
function tokenOf(nonce: string): string {
  const token = nonce.replace(SAFE_NONCE, "").slice(0, 32);

  return token === "" ? "0" : token;
}

/** The line that opens a wrapped region. */
export function openMarker(nonce: string): string {
  return `<<<UNTRUSTED:${tokenOf(nonce)}>>>`;
}

/** The line that closes it. Deliberately a different word, so the two cannot be confused. */
export function closeMarker(nonce: string): string {
  return `<<<END-UNTRUSTED:${tokenOf(nonce)}>>>`;
}

/**
 * Makes the marker alphabet unrepresentable in content. Lookalikes are used
 * rather than deletion: the text stays readable and its length stays honest,
 * so a reader (or an eval) can still see what the page actually said.
 */
export function neutralizeMarkers(text: string): string {
  return text.replaceAll("<<<", "‹‹‹").replaceAll(">>>", "›››");
}

/**
 * The content, wrapped: one open marker, the body, one close marker. Nothing in
 * the body can spell either marker, so the pair around the body is the only
 * pair in the output — a property the tests count rather than assume.
 */
export function wrapUntrusted(text: string, nonce: string): string {
  return [openMarker(nonce), neutralizeMarkers(text), closeMarker(nonce)].join("\n");
}
