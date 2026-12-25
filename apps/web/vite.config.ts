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
    proxy: {
      "/runs": API_ORIGIN,
      "/healthz": API_ORIGIN,
      "/metrics": API_ORIGIN,
      "/ui/metrics": API_ORIGIN,
    },
  },
});
