import { createHash } from "node:crypto";

/**
 * The one digest the identity helpers use: SHA-256, lowercase hex, 64
 * characters. It lives in `adapters` because `node:*` may not appear below it,
 * and the domain takes it as a parameter instead.
 */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
