import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { createMemoryRunStore, createMemoryStepOutputStore } from "@msa/core";

import { buildServer } from "../src/server.js";
import { UI_CSP } from "../src/ui.js";

/**
 * The mount point, asserted at the seam the browser actually uses: HTTP.
 *
 * The build is faked — a shell and one hashed asset — because what is under test
 * is how the API serves whatever `vite build` produced, not whether Vite works.
 */

const SHELL = '<!doctype html><html><body><div id="root"></div><script type="module" src="/ui/assets/app-abc123.js"></script></body></html>';

/** Big enough to pass the compressor's threshold, and repetitive enough to shrink. */
const ASSET = `export const answer = ${JSON.stringify("x".repeat(2000))};\n`;

async function withBuiltSite(body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "msa-ui-"));
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "index.html"), SHELL, "utf8");
  await writeFile(join(root, "assets", "app-abc123.js"), ASSET, "utf8");

  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function serverWith(root: string | undefined): ReturnType<typeof buildServer> {
  return buildServer({
    store: createMemoryRunStore(),
    outputs: createMemoryStepOutputStore(),
    ...(root === undefined ? {} : { uiRoot: root }),
  });
}

describe("the web face", () => {
  it("serves the shell at /ui without letting a browser cache it", async () => {
    await withBuiltSite(async (root) => {
      const server = serverWith(root);

      try {
        const response = await server.inject({ method: "GET", url: "/ui" });

        expect(response.statusCode).toBe(200);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers["content-security-policy"]).toBe(UI_CSP);
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
        expect(response.body).toContain('<div id="root"></div>');
      } finally {
        await server.close();
      }
    });
  });

  it("answers a client-side route with the shell, because the browser routes it", async () => {
    await withBuiltSite(async (root) => {
      const server = serverWith(root);

      try {
        const response = await server.inject({ method: "GET", url: "/ui/runs/run_abc" });

        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toContain("text/html");
        expect(response.body).toContain('<div id="root"></div>');
      } finally {
        await server.close();
      }
    });
  });

  it("caches a hashed asset for a year and compresses it", async () => {
    await withBuiltSite(async (root) => {
      const server = serverWith(root);

      try {
        const plain = await server.inject({ method: "GET", url: "/ui/assets/app-abc123.js" });
        const gzipped = await server.inject({
          method: "GET",
          url: "/ui/assets/app-abc123.js",
          headers: { "accept-encoding": "gzip" },
        });

        expect(plain.statusCode).toBe(200);
        expect(String(plain.headers["cache-control"])).toContain("immutable");
        expect(gzipped.headers["content-encoding"]).toBe("gzip");
        // The claim is not "a header is present" but "the bytes are smaller".
        expect(gzipped.rawPayload.length).toBeLessThan(plain.rawPayload.length);
        expect(gunzipSync(gzipped.rawPayload).toString("utf8")).toBe(ASSET);
      } finally {
        await server.close();
      }
    });
  });

  it("refuses to answer a missing asset with the shell", async () => {
    await withBuiltSite(async (root) => {
      const server = serverWith(root);

      try {
        const response = await server.inject({ method: "GET", url: "/ui/assets/app-missing.js" });

        expect(response.statusCode).toBe(404);
        expect(String(response.headers["content-type"])).not.toContain("text/html");
        expect(response.body).not.toContain('<div id="root"></div>');
      } finally {
        await server.close();
      }
    });
  });

  it("has exactly one method, because this face only reads", async () => {
    await withBuiltSite(async (root) => {
      const server = serverWith(root);

      try {
        const response = await server.inject({ method: "POST", url: "/ui" });

        expect(response.statusCode).toBe(404);
      } finally {
        await server.close();
      }
    });
  });

  it("stays out of the way when there is no build to serve", async () => {
    const server = serverWith(undefined);

    try {
      const missing = await server.inject({ method: "GET", url: "/ui" });
      const health = await server.inject({ method: "GET", url: "/healthz" });

      expect(missing.statusCode).toBe(404);
      // The API it was asked to be is untouched by the absence of a web build.
      expect(health.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("the build that is not there", () => {
  it("says so once instead of registering a mount point that can only fail", async () => {
    const root = join(tmpdir(), "msa-ui-absent");
    const seen: string[] = [];
    const server = buildServer({
      store: createMemoryRunStore(),
      outputs: createMemoryStepOutputStore(),
      uiRoot: root,
      onUiMissing: (missing) => {
        seen.push(missing);
      },
    });

    try {
      const response = await server.inject({ method: "GET", url: "/ui" });

      expect(response.statusCode).toBe(404);
      expect(seen).toEqual([root]);
    } finally {
      await server.close();
    }
  });
});
