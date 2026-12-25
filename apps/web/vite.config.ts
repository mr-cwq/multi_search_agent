import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Two bases on purpose. The build is served under `/ui/` by the API, so its asset
 * URLs must say so; the dev server serves the page at its own root, because there
 * is no API in front of it and pretending otherwise would make `pnpm dev` open a
 * URL that 404s.
 *
 * The proxy is the other half of that: in dev the page talks to the same paths it
 * will talk to in production, and they come from `:3000`.
 */
const API_ORIGIN = "http://127.0.0.1:3000";

export default defineConfig(({ command }) => ({
  base: command === "build" ? "/ui/" : "/",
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
}));
