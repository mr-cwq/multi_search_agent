import { readdir, readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const coreSrc = fileURLToPath(new URL("../../packages/core/src/", import.meta.url));
const noThrowScopes = ["domain", "application"];

/** Parses a source file and reports whether it contains a `throw` statement. */
function containsThrow(source: string, fileName = "probe.ts"): boolean {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2023, true);
  let found = false;

  const visit = (node: ts.Node): void => {
    if (ts.isThrowStatement(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return found;
}

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

describe("failure semantics guard", () => {
  it("detects a throw, so the scan is not vacuously green", async () => {
    const dir = await mkdtemp(join(tmpdir(), "msa-throw-"));
    try {
      const file = join(dir, "probe.ts");
      await writeFile(file, "export function boom(): never {\n  throw new Error('x');\n}\n", "utf8");
      expect(containsThrow(await readFile(file, "utf8"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("allows returning a Result instead of throwing", () => {
    expect(containsThrow("export const f = () => ({ ok: false });\n")).toBe(false);
  });

  it("keeps domain and application free of throw statements", async () => {
    for (const scope of noThrowScopes) {
      const files = await listTsFiles(join(coreSrc, scope));
      for (const file of files) {
        const source = await readFile(file, "utf8");
        expect(containsThrow(source, file), `${scope}: ${file}`).toBe(false);
      }
    }
  });

  it("actually has domain files to protect", async () => {
    const files = await listTsFiles(join(coreSrc, "domain"));
    expect(files.length).toBeGreaterThan(0);
  });
});
