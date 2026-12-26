/**
 * What every case here starts from, and the one thing every case must end on.
 *
 * `test` is Playwright's `test` plus an auto fixture that watches the browser: any
 * request that is not the page's own origin is recorded, and the case fails naming it.
 * The clause "no network" is therefore not a promise in a README — a page that reaches
 * out for a font, a stylesheet or an API variant fails here, in the case that did it,
 * with the URL it tried.
 *
 * The page's origin is read from Playwright's own `baseURL`, not restated here: one
 * place states the port, and the guard cannot disagree with the server it is watching.
 *
 * What the browser is *allowed* to reach is a launch flag too (see
 * `playwright.config.ts`): it cannot resolve a host that is not loopback, so an external
 * request has no route even if some code tried. Interception at the Playwright layer was
 * the obvious way to say this and it is the wrong one — routing a request pauses it, and
 * a paused `text/event-stream` stops streaming, which would quietly turn the live case
 * into a test of the guard.
 *
 * Server-to-server traffic is invisible here and is covered elsewhere: the fixture run
 * replays a cassette, so the API has no key to spend and no socket to open for as long
 * as the cassette is complete — which its own `expected.json` asserts.
 */
import { test as base, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface FixtureState {
  readonly db: string;
  readonly question: string;
  readonly reportRun: string;
  readonly runningRun: string;
  readonly blockedRun: string;
  readonly firstClaim: string;
  readonly citations: number;
}

/** What `serve.mjs` wrote when it built the database this API is reading. */
function state(): FixtureState {
  const path = fileURLToPath(new URL("../../.e2e/state.json", import.meta.url));

  return JSON.parse(readFileSync(path, "utf8")) as FixtureState;
}

export const fx = state();

/** `data:` and `blob:` are in-document: the page builds them from what it already has. */
function inDocument(url: string): boolean {
  return url.startsWith("data:") || url.startsWith("blob:");
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export const test = base.extend<{ external: string[] }>({
  external: [
    async ({ context, baseURL }, use) => {
      if (baseURL === undefined) {
        throw new Error("this suite needs `use.baseURL`: it is where the page is allowed to live");
      }

      const own = new URL(baseURL).origin;
      const external: string[] = [];

      context.on("request", (request) => {
        const url = request.url();
        if (!inDocument(url) && originOf(url) !== own) {
          external.push(`${request.method()} ${url}`);
        }
      });

      await use(external);

      expect(external, "the page asked something outside its own origin").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
