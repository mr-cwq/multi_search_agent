import { defineConfig, devices } from "@playwright/test";

/**
 * `pnpm web:e2e` — the page, loaded once, in a real browser.
 *
 * **What this suite is for.** The component tests run in happy-dom, which has no
 * `EventSource`, no scroll box, no animation clock and no real `fetch`: every live
 * behaviour there is a fake recomputing the same inputs. This is the one place the
 * built page is served, fetched, streamed and clicked by the product's own code,
 * with two processes behind it — an API reading a fixture database and `vite
 * preview` serving the built artifact.
 *
 * **What it costs.** One server pair, one fixture database rebuilt per run, one
 * chromium. Nothing dials the internet: the fixture run replays a cassette, and every
 * case fails if the browser asks for anything that is not the preview's own origin.
 *
 * `workers: 1` because there is one fixture and one live run: two cases resuming the
 * same run would be two writers racing one log, which is precisely the thing the
 * product refuses.
 */
const API_PORT = Number(process.env["E2E_API_PORT"] ?? 3100);
const PREVIEW_PORT = Number(process.env["E2E_PREVIEW_PORT"] ?? 4173);

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./e2e/test-results",
  // The builds are watched: a stale `dist` here would be a test of a page nobody ships.
  fullyParallel: false,
  workers: 1,
  forbidOnly: process.env["CI"] === "true",
  retries: process.env["CI"] === "true" ? 1 : 0,
  // The give-up case waits half a minute on purpose (see `live.spec.ts`), so the per-case
  // budget is generous rather than tuned around the fastest machine.
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],

  use: {
    baseURL: `http://127.0.0.1:${String(PREVIEW_PORT)}/ui/`,
    // No trace by default: a trace is megabytes and this suite's failures are names
    // and counts, not pixels. `--trace on` when someone needs one.
    trace: "off",
    // A browser that speaks the reader's own language, because the page does.
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
  },

  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          // The browser cannot resolve a host that is not loopback, so a page that
          // reached for a font, a CDN or a third-party API is both recorded by
          // `e2e/support/env.ts` and physically unable to reach it. Interception at the
          // Playwright layer was the obvious way to say this and it is the wrong one:
          // routing a request pauses it, and a paused `text/event-stream` stops
          // streaming, which would quietly turn the live case into a test of the guard.
          args: ["--host-resolver-rules=MAP * 127.0.0.1"],
        },
      },
    },
  ],

  webServer: [
    {
      // Builds the fixture database, then starts the API on it. Playwright waits for
      // `/healthz`, so no case can load a page against a half-built fixture.
      command: "node e2e/fixtures/serve.mjs",
      url: `http://127.0.0.1:${String(API_PORT)}/healthz`,
      reuseExistingServer: false,
      timeout: 180_000,
      // The port flows from here, the one place that knows both ends: `serve.mjs` reads
      // `E2E_API_PORT`, and `vite.config.ts` reads it for the proxy target. Stated twice,
      // a drift would be a preview proxying a dead port — the failure this suite would
      // blame on the page.
      env: { E2E_API_PORT: String(API_PORT) },
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      // The built artifact, at the mount the product uses (`/ui/`), forwarding the read
      // surface to the API. `web:e2e` builds before it starts, so this serves this
      // commit's page.
      //
      // `--host 127.0.0.1` is not cosmetic: `vite preview` defaults to `localhost`, and
      // on Windows that resolves to `::1` first, so a server started that way answers
      // `http://localhost:4173` and refuses `http://127.0.0.1:4173` — which is the
      // address the API and every case here use. `--strictPort` keeps a busy port an
      // honest failure instead of a second server on a port nothing will read.
      command: "pnpm exec vite preview --host 127.0.0.1 --strictPort",
      url: `http://127.0.0.1:${String(PREVIEW_PORT)}/ui/`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        E2E_API_PORT: String(API_PORT),
        E2E_PREVIEW_PORT: String(PREVIEW_PORT),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
});
