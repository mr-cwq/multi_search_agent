import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * One base, in development as well as in the build: `/ui/`.
 *
 * The earlier split (`/` in dev, `/ui/` in build) made `pnpm dev` open an address the
 * built page never uses, so a deep link like `/ui/runs/<id>` was only ever exercised
 * against `@fastify/static` — the one environment nobody is sitting in while writing
 * the link. Serving dev at the same base means the router's `BASE_URL`, the shell's
 * absolute `/ui/assets/...`, and a pasted link all behave the same in both places.
 *
 * The proxy is the other half: the page talks to the same root-relative API paths it
 * will talk to in production, and they come from `:3000`. `/ui/metrics` is on the list
 * because it is a JSON endpoint (ADR-0028), not a page.
 */
const API_ORIGIN = "http://127.0.0.1:3000";

/**
 * Where `vite preview` forwards the read surface during `pnpm web:e2e`.
 *
 * A second constant rather than the dev one: the e2e API is started by
 * `e2e/fixtures/serve.mjs` on its own port with its own fixture database, so the
 * suite and a developer's own `pnpm dev:web` + API can run at the same time without
 * one serving the other's data.
 */
const E2E_API_ORIGIN = `http://127.0.0.1:${process.env["E2E_API_PORT"] ?? "3100"}`;

/**
 * The read surface, as the page addresses it: root-relative, from the same origin it
 * was loaded from. One list, because there are two faces that must proxy the same set
 * — the dev server and `vite preview` — and a path added to one but not the other is a
 * 404 that only shows up in the face nobody edited.
 */
const READ_PATHS = ["/runs", "/healthz", "/metrics", "/ui/metrics"] as const;

function proxyTo(origin: string): Record<string, string> {
  return Object.fromEntries(READ_PATHS.map((path) => [path, origin]));
}

export default defineConfig({
  base: "/ui/",
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // The artifact is served from the same origin as the API, so there is nothing
    // to fetch from anywhere else — and a source map that ships is a source map
    // someone can read off the wire.
    sourcemap: false,
  },
  server: {
    proxy: proxyTo(API_ORIGIN),
  },
  /**
   * `vite preview` serves the built page for the e2e suite (`pnpm web:e2e`), and it
   * needs the same doubles the dev server proxies: the page always speaks root-relative
   * paths, so a preview that answered them itself would 404 on every read. The API port
   * is the e2e suite's (`E2E_API_PORT`), not the dev one, so a developer's own `:3000`
   * can be running at the same time.
   */
  preview: {
    port: Number(process.env["E2E_PREVIEW_PORT"] ?? 4173),
    strictPort: true,
    proxy: proxyTo(E2E_API_ORIGIN),
  },
});
