import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const repoRoot = new URL("../../", import.meta.url);

type Manifest = {
  engines?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

function readJson(path: URL): Manifest {
  return JSON.parse(readFileSync(path, "utf8")) as Manifest;
}

function dependencyNames(manifest: Manifest): string[] {
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ];
}

// The dependency whitelist is deliberately hard-coded. Adding a package means
// editing this list, which is the point: dependencies are a reviewed decision.
const ALLOWED: Record<string, string[]> = {
  "package.json": [
    // The contract suite at the root imports both core entries, and pnpm only links
    // a workspace package into the manifests that name it.
    "@msa/core",
    "@types/better-sqlite3",
    "@types/node",
    "@vitest/coverage-v8",
    "better-sqlite3",
    "eslint",
    "typescript",
    "typescript-eslint",
    "vitest",
  ],
  "apps/api/package.json": ["@fastify/compress", "@fastify/static", "@msa/core", "fastify"],
  "apps/cli/package.json": ["@msa/core", "@types/better-sqlite3", "better-sqlite3"],
  // The second ledger (ADR-0025): UI dependencies live here and nowhere else.
  // `@testing-library/dom` is here because `@testing-library/react` declares it as
  // a required peer, and pnpm's tree has no other way to resolve it.
  // `zod` is here for types only: `paths` points `@msa/core/browser` at core's
  // `src`, whose schemas import it. At runtime it is core's dependency.
  // `@msa/core` is here for the *build order*: the bundle imports the door through
  // `exports`, so `vite build` needs `packages/core/dist` to exist, and pnpm only
  // orders `-r run build` by a declared edge. Without it the two build in parallel and
  // the web fails on a clean checkout.
  "apps/web/package.json": ["@msa/core", "@testing-library/dom", "@testing-library/react", "@types/react", "@types/react-dom", "@vitejs/plugin-react", "happy-dom", "react", "react-dom", "vite", "zod"],
  "packages/core/package.json": ["@mozilla/readability", "@opentelemetry/api", "@opentelemetry/context-async-hooks", "@opentelemetry/resources", "@opentelemetry/sdk-trace-base", "@opentelemetry/sdk-trace-node", "@types/better-sqlite3", "better-sqlite3", "jsonc-parser", "linkedom", "pino", "robots-parser", "undici", "zod"],
};

describe("package contract", () => {
  it("declares a node engine and enforces it at install time", () => {
    const root = readJson(new URL("package.json", repoRoot));
    const npmrc = readFileSync(new URL(".npmrc", repoRoot), "utf8");
    const workspace = readFileSync(new URL("pnpm-workspace.yaml", repoRoot), "utf8");

    expect(root.engines?.["node"]).toBe(">=22.23.0");
    // pnpm 12 only warns on `.npmrc engine-strict`; the setting that actually
    // fails the install lives in pnpm-workspace.yaml as `engineStrict`.
    expect(workspace).toMatch(/^engineStrict:\s*true$/m);
    expect(npmrc).toMatch(/engine-strict\s*=\s*true/);
  });

  it("keeps every dependency inside the reviewed whitelist", () => {
    for (const [manifestPath, allowed] of Object.entries(ALLOWED)) {
      const names = dependencyNames(readJson(new URL(manifestPath, repoRoot)));
      expect([...names].sort(), manifestPath).toEqual([...allowed].sort());
    }
  });

  it("keeps the runtime version constant equal to the manifest version", () => {
    const root = readJson(new URL("package.json", repoRoot)) as Manifest & { version?: string };
    const source = readFileSync(new URL("packages/core/src/index.ts", repoRoot), "utf8");
    const declared = /APP_VERSION\s*=\s*"([^"]+)"/.exec(source)?.[1];

    expect(declared).toBe(root.version);
  });

  it("pins the workspace manager and marks every package private", () => {
    const root = readJson(new URL("package.json", repoRoot)) as Manifest & {
      packageManager?: string;
      private?: boolean;
    };

    expect(root.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
    expect(root.private).toBe(true);
    for (const path of ["apps/api/package.json", "apps/cli/package.json", "apps/web/package.json", "packages/core/package.json"]) {
      const manifest = readJson(new URL(path, repoRoot)) as Manifest & { private?: boolean };
      expect(manifest.private, path).toBe(true);
    }
  });
});
