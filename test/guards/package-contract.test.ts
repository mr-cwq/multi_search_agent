import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const repoRoot = new URL("../../", import.meta.url);

type Manifest = {
  engines?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

function readJson(path: URL): Manifest {
  return JSON.parse(readFileSync(path, "utf8")) as Manifest;
}

function dependencyNames(manifest: Manifest): string[] {
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ];
}

/**
 * The importer blocks of `pnpm-lock.yaml`, as `{ name → dependency names }`.
 *
 * Deliberately a reader of the shape rather than a YAML parser: what the guard
 * needs is the names each importer declares, which sit at one fixed indentation
 * under one of three section keys. A real parser would be a dependency, and this
 * is the one place the dependency list is not allowed to grow casually.
 *
 * A format change that this reader does not understand fails *safe*: it collects
 * fewer names, and the equality assertion below then goes red rather than quietly
 * agreeing with a lockfile it never read.
 *
 * The file can hold more than one document (`---`-separated) and more than one of
 * them can carry `importers:` — the first is about the packages pnpm manages for
 * itself and names no dependencies, the workspace one comes later. Reading them all
 * and merging by importer name costs nothing and does not depend on which is which.
 */
function importerBlocks(lockfile: string): Map<string, Set<string>> {
  const blocks = new Map<string, Set<string>>();

  for (const document of lockfile.split(/^---$/m)) {
    if (!/^importers:$/m.test(document)) {
      continue;
    }

    let importer: Set<string> | undefined;
    let inDependencies = false;

    for (const line of document.split("\n")) {
      if (line === "" || line.startsWith("#")) {
        continue;
      }

      const indent = line.length - line.trimStart().length;
      const text = line.trim();
      const key = /^'?([^']+)'?:(?:\s.*)?$/.exec(text)?.[1];

      if (key === undefined) {
        continue;
      }

      if (indent === 2 && text.endsWith(":")) {
        importer = blocks.get(key) ?? new Set<string>();
        blocks.set(key, importer);
        inDependencies = false;
      } else if (indent === 4) {
        inDependencies = /^(?:dependencies|devDependencies|optionalDependencies):$/.test(text);
      } else if (indent === 6 && inDependencies) {
        importer?.add(key);
      }
    }
  }

  if (blocks.size === 0) {
    throw new Error("pnpm-lock.yaml has no document with an `importers:` section");
  }

  return blocks;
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
  "apps/web/package.json": ["@msa/core", "@playwright/test", "@testing-library/dom", "@testing-library/react", "@types/react", "@types/react-dom", "@vitejs/plugin-react", "happy-dom", "react", "react-dom", "vite", "zod"],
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

  it("copies every workspace manifest before the image installs", () => {
    const dockerfile = readFileSync(new URL("Dockerfile", repoRoot), "utf8");
    const installAt = dockerfile.indexOf("pnpm install --frozen-lockfile");

    expect(installAt).toBeGreaterThan(-1);

    // The root manifest set first: the lockfile and the workspace list are what
    // `pnpm install` reads before it knows a package exists.
    for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]) {
      expect(dockerfile, `the image must copy ${file}`).toContain(file);
    }

    // Then every member. Derived from the reviewed list rather than hand-written,
    // because the failure this prevents is a *new* workspace package whose manifest
    // is missing from the image: the install then resolves a directory that is not
    // there, and the build fails on a line that mentions nothing about the cause.
    for (const path of Object.keys(ALLOWED).filter((candidate) => candidate !== "package.json")) {
      const directory = path.slice(0, path.lastIndexOf("/"));
      const copy = `COPY ${path} ${directory}/`;

      expect(dockerfile, `the image must copy ${path} before installing`).toContain(copy);
      expect(dockerfile.indexOf(copy), `${path} is copied before pnpm install`).toBeLessThan(installAt);
    }
  });

  it("keeps a lockfile the image can install from, frozen", () => {
    const importers = importerBlocks(readFileSync(new URL("pnpm-lock.yaml", repoRoot), "utf8"));

    // `--frozen-lockfile` fails when an importer disagrees with its manifest: a
    // dependency added without re-locking, or one removed and left behind. Asserting
    // the two agree is that check, run without a network or a node_modules.
    for (const manifestPath of Object.keys(ALLOWED)) {
      const importer = manifestPath === "package.json" ? "." : manifestPath.slice(0, -"/package.json".length);
      const block = importers.get(importer);

      expect(block, `${importer} must be an importer in pnpm-lock.yaml`).toBeDefined();
      expect([...(block ?? [])].sort(), `${importer} agrees with ${manifestPath}`).toEqual(
        [...dependencyNames(readJson(new URL(manifestPath, repoRoot)))].sort(),
      );
    }
  });
});
