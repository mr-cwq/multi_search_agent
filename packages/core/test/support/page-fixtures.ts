import { existsSync, readFileSync } from "node:fs";

import type { AppErrorCode } from "../../src/domain/errors.js";
import { MOJIBAKE_PAGE } from "./mojibake-page.js";

/**
 * The six ingest fixtures, as data.
 *
 * Each fixture directory holds its own `expect.json`, so what a case expects is
 * written next to the page it is about rather than in the test: `mustContain`
 * is the sentence that proves the article was read, `mustNotContain` is the
 * furniture that proves the chrome was not, and `payload` (injection only) is
 * what must survive inside the untrusted boundary and nowhere outside it.
 *
 * Two fixtures have no HTML at all, because their pages never reach extraction:
 * an oversized body and a redirect that is refused are fetch outcomes, and the
 * point of listing them here is that the ingest step must not see them.
 */

export const PAGE_FIXTURE_NAMES = [
  "normal",
  "huge",
  "redirect-loop",
  "private-net",
  "injection",
  "garbled",
] as const;

export type PageFixtureName = (typeof PAGE_FIXTURE_NAMES)[number];

export interface PageExpectation {
  /** The route the fixture site serves this fixture on. */
  readonly route: string;
  readonly outcome: "document" | "refused";
  readonly mustContain?: readonly string[];
  readonly mustNotContain?: readonly string[];
  readonly payload?: readonly string[];
  /** Marker-shaped strings the page tried to forge; they must not survive as markers. */
  readonly forgedMarkers?: readonly string[];
  /** For `refused`: the code the fetch must fail with, and the reason it must give. */
  readonly code?: AppErrorCode;
  readonly reason?: string;
}

function fixtureUrl(name: PageFixtureName, file: string): URL {
  return new URL(`../fixtures/pages/${name}/${file}`, import.meta.url);
}

export function loadExpectation(name: PageFixtureName): PageExpectation {
  return JSON.parse(readFileSync(fixtureUrl(name, "expect.json"), "utf8")) as PageExpectation;
}

/** The bytes the site serves for a fixture, or `null` when the fixture has no page of its own. */
export function pageBytes(name: PageFixtureName): Buffer | null {
  if (name === "garbled") {
    return Buffer.from(MOJIBAKE_PAGE);
  }

  const path = fixtureUrl(name, "page.html");

  return existsSync(path) ? Buffer.from(readFileSync(path, "utf8"), "utf8") : null;
}

/** Route → the bytes to serve there. Built once so the site can answer from a map. */
export const PAGE_BYTES: ReadonlyMap<string, Buffer> = new Map(
  PAGE_FIXTURE_NAMES.flatMap((name) => {
    const bytes = pageBytes(name);

    return bytes === null ? [] : [[loadExpectation(name).route, bytes] as const];
  }),
);
