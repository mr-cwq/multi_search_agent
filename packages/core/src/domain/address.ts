import { appError } from "./errors.js";
import type { AppError } from "./errors.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";

/**
 * Whether the fetcher is allowed to dial an address at all.
 *
 * Two questions, both answered without touching the network: what shape may a
 * target URL have, and which of the addresses a resolver returned may be
 * connected to. The connecting itself — and the check that the socket landed
 * on the address that was validated — belongs to the adapter.
 */

export type AddressKind =
  | "public"
  | "private"
  | "loopback"
  | "link_local"
  | "metadata"
  | "reserved"
  | "multicast"
  | "unspecified"
  | "invalid";

/** The machine-readable half of a block: `E_FETCH_BLOCKED` plus one of these. */
export type RejectionReason =
  | "bad_scheme"
  | "bad_port"
  | "credentials"
  | "private_address"
  | "metadata_address"
  | "unresolvable"
  | "rebinding";

export interface DialableUrl {
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
}

/** Ports the fetcher dials. Anything else is a service port, not a web page. */
const ALLOWED_PORTS: readonly number[] = [80, 443];

/** Hostnames whose only job is to serve cloud credentials. */
const METADATA_HOSTS: readonly string[] = [
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
];

function blocked(target: string, reason: RejectionReason, message: string): AppError {
  return appError("E_FETCH_BLOCKED", `${message}: ${target}`, { reason, target });
}

function parseIPv4(text: string): readonly number[] | null {
  const parts = text.split(".");

  if (parts.length !== 4) {
    return null;
  }

  const octets: number[] = [];

  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) {
      return null;
    }

    const value = Number(part);

    if (value > 255) {
      return null;
    }

    octets.push(value);
  }

  return octets;
}

function parseGroups(part: string): readonly number[] | null {
  if (part === "") {
    return [];
  }

  const groups: number[] = [];

  for (const piece of part.split(":")) {
    if (!/^[0-9a-fA-F]{1,4}$/u.test(piece)) {
      return null;
    }

    groups.push(Number.parseInt(piece, 16));
  }

  return groups;
}

/**
 * Eight 16-bit groups, or null. Accepts the compressed form, a zone id, the
 * surrounding brackets a URL keeps, and a dotted IPv4 tail (`::ffff:1.2.3.4`).
 */
function parseIPv6(text: string): readonly number[] | null {
  let value = text;

  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }

  const zone = value.indexOf("%");

  if (zone !== -1) {
    value = value.slice(0, zone);
  }

  if (!value.includes(":")) {
    return null;
  }

  const tail: number[] = [];

  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    const octets = parseIPv4(value.slice(lastColon + 1));

    if (octets === null) {
      return null;
    }

    tail.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0));
    tail.push(((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
    value = value.slice(0, lastColon + 1);
    value = value.endsWith(":") ? value.slice(0, -1) : value;
  }

  const halves = value.split("::");

  if (halves.length > 2) {
    return null;
  }

  const left = parseGroups(halves[0] ?? "");
  const right = halves.length === 2 ? parseGroups(halves[1] ?? "") : [];

  if (left === null || right === null) {
    return null;
  }

  const known = [...left, ...right, ...tail];

  if (halves.length === 1) {
    return known.length === 8 ? known : null;
  }

  if (known.length > 7) {
    return null;
  }

  const zeros = new Array<number>(8 - known.length).fill(0);

  return [...left, ...zeros, ...right, ...tail];
}

/** True when the eight groups are the IPv4-mapped form, `::ffff:a.b.c.d`. */
function mappedIPv4(groups: readonly number[]): readonly number[] | null {
  const isMapped =
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff &&
    groups.length === 8;

  if (!isMapped) {
    return null;
  }

  const high = groups[6] ?? 0;
  const low = groups[7] ?? 0;

  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function classifyIPv4(octets: readonly number[]): AddressKind {
  const first = octets[0] ?? 0;
  const second = octets[1] ?? 0;
  const third = octets[2] ?? 0;
  const fourth = octets[3] ?? 0;

  if (first === 169 && second === 254 && third === 169 && fourth === 254) {
    return "metadata";
  }
  if (first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31)) {
    return "private";
  }
  if (first === 127) {
    return "loopback";
  }
  if (first === 169 && second === 254) {
    return "link_local";
  }
  if (first === 100 && second >= 64 && second <= 127) {
    // Carrier-grade NAT, which is where the Alibaba metadata service lives.
    return "reserved";
  }
  if (first === 0 || (first === 192 && second === 0 && (third === 0 || third === 2))) {
    return "reserved";
  }
  if (first === 198 && (second === 18 || second === 19)) {
    return "reserved";
  }
  if ((first === 198 && second === 51 && third === 100) || (first === 203 && second === 0 && third === 113)) {
    return "reserved";
  }
  if (first >= 224 && first <= 239) {
    return "multicast";
  }
  if (first >= 240) {
    return "reserved";
  }

  return "public";
}

function classifyIPv6(groups: readonly number[]): AddressKind {
  const mapped = mappedIPv4(groups);

  if (mapped !== null) {
    return classifyIPv4(mapped);
  }

  const first = groups[0] ?? 0;
  const second = groups[1] ?? 0;

  if (groups.every((group) => group === 0)) {
    return "unspecified";
  }
  if (groups.slice(0, 7).every((group) => group === 0) && (groups[7] ?? 0) === 1) {
    return "loopback";
  }
  if ((first & 0xfe00) === 0xfc00) {
    return "private"; // fc00::/7, unique local
  }
  if ((first & 0xffc0) === 0xfe80) {
    return "link_local"; // fe80::/10
  }
  if ((first & 0xff00) === 0xff00) {
    return "multicast"; // ff00::/8
  }
  if ((first === 0x2001 && second === 0x0db8) || (first === 0x64 && second === 0xff9b)) {
    return "reserved"; // 2001:db8::/32 documentation, 64:ff9b::/96 NAT64
  }

  return "public";
}

export function classifyAddress(text: string): AddressKind {
  const trimmed = text.trim();
  const octets = parseIPv4(trimmed);

  if (octets !== null) {
    return classifyIPv4(octets);
  }

  const groups = parseIPv6(trimmed);

  return groups === null ? "invalid" : classifyIPv6(groups);
}

/** One spelling per address, so two forms of the same peer compare equal. */
export function normalizeAddress(text: string): string | null {
  const trimmed = text.trim();
  const octets = parseIPv4(trimmed);

  if (octets !== null) {
    return octets.join(".");
  }

  const groups = parseIPv6(trimmed);

  if (groups === null) {
    return null;
  }

  const mapped = mappedIPv4(groups);

  return mapped === null ? groups.map((group) => group.toString(16)).join(":") : mapped.join(".");
}

export function checkTargetUrl(raw: string): Result<DialableUrl, AppError> {
  let parsed: URL;

  try {
    parsed = new URL(raw);
  } catch {
    return err(blocked(raw, "bad_scheme", "not an absolute URL"));
  }

  const scheme = parsed.protocol === "https:" ? "https" : parsed.protocol === "http:" ? "http" : null;

  if (scheme === null) {
    return err(blocked(raw, "bad_scheme", `unsupported scheme ${parsed.protocol}`));
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return err(blocked(raw, "credentials", "credentials in the URL"));
  }

  const host = parsed.hostname.replace(/^\[/u, "").replace(/\]$/u, "").toLowerCase();

  if (host === "") {
    return err(blocked(raw, "unresolvable", "empty host"));
  }

  const port = parsed.port === "" ? (scheme === "https" ? 443 : 80) : Number(parsed.port);

  if (!ALLOWED_PORTS.includes(port)) {
    return err(blocked(raw, "bad_port", `port ${String(port)} is not dialled`));
  }

  return ok({ scheme, host, port });
}

function reasonFor(kind: AddressKind): RejectionReason {
  return kind === "metadata" ? "metadata_address" : "private_address";
}

/**
 * Every address in the answer must be public. A name that resolves to one
 * public and one private address is refused outright: picking the good one
 * would make the outcome depend on which address the connector happened to try.
 */
export function checkAddresses(
  host: string,
  addresses: readonly string[],
): Result<readonly string[], AppError> {
  const name = host.trim().toLowerCase();

  if (METADATA_HOSTS.includes(name)) {
    return err(blocked(name, "metadata_address", "cloud metadata hostname"));
  }

  if (addresses.length === 0) {
    return err(blocked(name, "unresolvable", "the resolver returned no address"));
  }

  for (const address of addresses) {
    const kind = classifyAddress(address);

    if (kind === "invalid") {
      return err(blocked(name, "unresolvable", `${address} is not an address`));
    }

    if (kind !== "public") {
      return err(blocked(name, reasonFor(kind), `${address} is ${kind}`));
    }
  }

  return ok([...addresses]);
}

/**
 * The socket must land where the resolver was validated, not where the name
 * points now — DNS can answer differently twice, which is the whole trick.
 */
export function assertPeerMatches(allowed: readonly string[], peer: string): Result<void, AppError> {
  const seen = normalizeAddress(peer);

  if (seen !== null && allowed.some((address) => normalizeAddress(address) === seen)) {
    return ok(undefined);
  }

  return err(blocked(peer, "rebinding", "the connection landed on an address that was not validated"));
}
