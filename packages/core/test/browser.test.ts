import { readFileSync } from "node:fs";
import { posix, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The guard behind core's second public door (ADR-0025).
 *
 * `browser.ts` re-exports, and re-exporting is only safe while everything it
 * reaches is loadable in a page. eslint can see one line; this walks the closure.
 * A module three hops down that imports `node:fs` produces a bundle that compiles
 * and then fails at runtime in the only environment we ship it to.
 */

const srcDir = fileURLToPath(new URL("../src/", import.meta.url)).split(sep).join("/");

/** Every specifier a source file names, in the order written, duplicates dropped. */
export function specifiersOf(text: string): readonly string[] {
  const found = new Set<string>();

  for (const pattern of [/\bfrom\s+["']([^"']+)["']/g, /\bimport\s+["']([^"']+)["']/g]) {
    for (const [, specifier] of text.matchAll(pattern)) {
      if (specifier !== undefined) {
        found.add(specifier);
      }
    }
  }

  return [...found];
}

const RELATIVE = /^\.\.?\//;

/** `./domain/status.js` → `domain/status.ts`; `null` means "this file has no text". */
function resolveRelative(from: string, specifier: string): string | null {
  const joined = posix.normalize(posix.join(posix.dirname(from), specifier));
  if (joined.startsWith("..")) {
    return null;
  }
  if (!joined.endsWith(".js")) {
    return null;
  }

  return `${joined.slice(0, -".js".length)}.ts`;
}

interface Closure {
  /** Every specifier seen anywhere in the closure, relative or not. */
  readonly specifiers: readonly string[];
  /** Source files the entry reaches, as posix paths relative to `src`. */
  readonly files: readonly string[];
}

/**
 * Breadth-first over relative imports from `entry`, with `read` injected so the
 * guard can be shown failing on a tree that contains a `node:` import without
 * planting one in the real source.
 */
export function closureOf(entry: string, read: (path: string) => string | null): Closure {
  const seen = new Set<string>([entry]);
  const specifiers = new Set<string>();
  const queue = [entry];

  while (queue.length > 0) {
    const file = queue.shift() as string;
    const text = read(file);
    if (text === null) {
      continue;
    }

    for (const specifier of specifiersOf(text)) {
      specifiers.add(specifier);
      if (!RELATIVE.test(specifier)) {
        continue;
      }

      const next = resolveRelative(file, specifier);
      if (next !== null && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }

  return { specifiers: [...specifiers], files: [...seen].sort() };
}

function readSource(path: string): string | null {
  try {
    return readFileSync(posix.join(srcDir, path), "utf8");
  } catch {
    return null;
  }
}

/**
 * The folders and the use cases the door is allowed to open onto.
 *
 * `application/` is a short allowlist rather than a folder because most of it is
 * wiring: each name here is a pure function over domain types, and adding one is a
 * deliberate edit to this line.
 */
const ALLOWED_RELATIVE =
  /^\.\/(domain|contracts)\/|^\.\/application\/(describe-event|run-usage|step-failures|step-summary)\.js$/;
const ALLOWED_PACKAGES: readonly string[] = ["zod"];

const graph = closureOf("browser.ts", readSource);

describe("the browser door", () => {
  it("opens only onto domain, contracts and the two use cases", () => {
    const entry = readSource("browser.ts") ?? "";
    const fromEntry = specifiersOf(entry).filter((specifier) => RELATIVE.test(specifier));

    expect(fromEntry.length).toBeGreaterThan(0);
    for (const specifier of fromEntry) {
      expect(specifier, `${specifier} is not behind the door`).toMatch(ALLOWED_RELATIVE);
    }
  });

  it("never names a node built-in", () => {
    const nodeImports = graph.specifiers.filter((specifier) => specifier.startsWith("node:"));

    expect(nodeImports).toEqual([]);
  });

  it("never names a package outside the allowlist", () => {
    const packages = graph.specifiers.filter(
      (specifier) => !RELATIVE.test(specifier) && !specifier.startsWith("node:"),
    );
    const unexpected = packages.filter((name) => !ALLOWED_PACKAGES.includes(name));

    expect(unexpected).toEqual([]);
    // `zod` is here because the schemas are here; anything else being reachable
    // would mean the door had widened without this line being edited.
    expect(packages).toContain("zod");
  });

  it("would see a node: import if one were planted", () => {
    // The negative that makes the two assertions above evidence rather than a
    // green tick: the walker, given a tree with a built-in in it, reports it.
    const planted = closureOf("browser.ts", (path) => {
      if (path === "browser.ts") {
        return 'export * from "./domain/leak.js";\n';
      }
      if (path === "domain/leak.ts") {
        return 'import { readFileSync } from "node:fs";\n';
      }

      return null;
    });

    expect(planted.files).toEqual(["browser.ts", "domain/leak.ts"]);
    expect(planted.specifiers).toContain("node:fs");
  });

  it("would see a stray package if one were planted", () => {
    const planted = closureOf("browser.ts", (path) => {
      if (path === "browser.ts") {
        return 'export { format } from "better-sqlite3";\n';
      }

      return null;
    });

    const packages = planted.specifiers.filter((specifier) => !RELATIVE.test(specifier));
    expect(packages.filter((name) => !ALLOWED_PACKAGES.includes(name))).toEqual(["better-sqlite3"]);
  });
});
