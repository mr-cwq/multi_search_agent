import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import compress from "@fastify/compress";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * The web face, mounted under one prefix (ADR-0026).
 *
 * `/ui` is not a page in the routing sense — it is a **prefix**. Everything the
 * browser needs lives below it, so a future client-side route can never collide
 * with `/runs/:id`, and "which of these two things answered" is decided by the
 * path rather than by the order routes happened to be registered in.
 *
 * Two rules are load-bearing and both are asserted rather than described:
 *
 * - **The hashed assets are immutable, the shell is not.** A file whose name
 *   contains its own digest cannot change without changing its name, so caching it
 *   for a year is correct; `index.html` names those digests, so caching it is how a
 *   deploy never reaches a browser that already has the old shell.
 * - **A missing asset is a 404, not the shell.** Answering a `.js` request with
 *   `text/html` turns "the build is not here" into "the JavaScript has a syntax
 *   error", which is the one diagnosis nobody can act on.
 */

export const UI_PREFIX = "/ui";

/**
 * No `unsafe-inline`, no `unsafe-eval`, no third-party origin: the page loads only
 * what it was served with. That is what makes "no auth; the boundary is the host
 * and the proxy" (ADR-0026) an argument rather than a hope.
 */
export const UI_CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

/** The only types worth compressing here; everything else passes through untouched. */
const COMPRESSIBLE = /^(?:text\/html|text\/css|text\/plain|text\/javascript|application\/javascript|application\/json|image\/svg\+xml)/u;

export interface UiOptions {
  /** The directory `vite build` produced: an `index.html` beside an `assets/`. */
  readonly root: string;
  /** Called when the build is absent, so the process can say so instead of 404ing forever. */
  readonly onMissing?: (root: string) => void;
}

function isUnderUi(url: string): boolean {
  return url === UI_PREFIX || url.startsWith(`${UI_PREFIX}/`) || url.startsWith(`${UI_PREFIX}?`);
}

function shellHeaders(reply: FastifyReply): FastifyReply {
  return reply
    .header("content-security-policy", UI_CSP)
    .header("x-content-type-options", "nosniff")
    .header("referrer-policy", "no-referrer");
}

export function registerUi(server: FastifyInstance, options: UiOptions): void {
  const indexFile = join(options.root, "index.html");
  const assetsRoot = join(options.root, "assets");

  // A build that is not there is a deployment mistake, not a request-time surprise:
  // registering routes that can only fail would turn it into a 500 per request.
  if (!existsSync(indexFile)) {
    options.onMissing?.(options.root);

    return;
  }

  server.register(compress, {
    global: true,
    encodings: ["gzip"],
    // Below this, gzip costs more bytes than it saves; the shell is bigger than it.
    threshold: 256,
    // An allowlist, not a denylist: `text/event-stream` must never be buffered by a
    // compressor, and a denylist is one forgotten content type away from doing it.
    customTypes: COMPRESSIBLE,
  });

  if (existsSync(assetsRoot)) {
    server.register(fastifyStatic, {
      root: assetsRoot,
      prefix: `${UI_PREFIX}/assets/`,
      immutable: true,
      maxAge: "365d",
      index: false,
    });
  } else {
    // A shell with no assets is a shell that cannot run. Saying so in plain text is
    // better than answering with HTML, and both are better than a 500 per request.
    server.get(`${UI_PREFIX}/assets/*`, (_request, reply) =>
      reply.code(404).type("text/plain; charset=utf-8").send("the web build has no assets"),
    );
  }

  const sendShell = async (_request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const html = await readFile(indexFile, "utf8");

    return shellHeaders(reply).header("cache-control", "no-store").type("text/html; charset=utf-8").send(html);
  };

  // `/ui` and `/ui/` both land on the shell: the first is what people paste, the
  // second is what a directory-shaped URL becomes after one redirect too many.
  server.get(UI_PREFIX, sendShell);
  server.get(`${UI_PREFIX}/`, sendShell);

  /**
   * Every other path below the prefix is a client-side route, so it gets the shell
   * and the browser decides what to render.
   *
   * The static plugin's `/ui/assets/*` is more specific than this wildcard, so a
   * missing asset is answered by the plugin's own 404 and never reaches this
   * handler — which is the property the "a missing asset is not the shell" rule
   * needs in order to be true rather than intended.
   */
  server.get(`${UI_PREFIX}/*`, sendShell);

  // The headers belong to every response below the prefix, including the static
  // ones the plugin answers on its own.
  server.addHook("onRequest", async (request, reply) => {
    if (isUnderUi(request.url)) {
      shellHeaders(reply);
    }
  });
}
