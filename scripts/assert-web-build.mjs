/**
 * Asserts the shape of `apps/web/dist` right after `vite build`.
 *
 * It runs as the second half of `web:build` rather than from a test file, because
 * what it checks is a property of the artifact: a suite that read `dist` would be a
 * suite whose result depended on whether the build had run yet.
 *
 * The three rules are the ones a browser will actually enforce on this page, and
 * each of them is a way the page breaks without anything throwing at build time:
 *
 *   1. every `src`/`href` points under `/ui/assets/`, so a deep link such as
 *      `/ui/runs/run_abc` loads the same chunk a visit to `/ui` would — a relative
 *      path would resolve against `/ui/runs/` and 404;
 *   2. every referenced file exists, because a typo in `base` produces a page that
 *      builds and then loads nothing;
 *   3. nothing inline: no inline `<script>` body, no `<style>`, and no absolute
 *      external URL — the CSP is `default-src 'self'` and would refuse all three.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../apps/web/dist/", import.meta.url));
const problems = [];

if (!existsSync(join(dist, "index.html"))) {
  problems.push(`no index.html under ${dist}`);
} else {
  const html = readFileSync(join(dist, "index.html"), "utf8");

  for (const [, ref] of html.matchAll(/\b(?:src|href)="([^"]*)"/g)) {
    if (/^(?:https?:)?\/\//.test(ref)) {
      problems.push(`external reference ${ref}`);
      continue;
    }
    if (!ref.startsWith("/ui/assets/")) {
      problems.push(`${ref} is not under /ui/assets/`);
      continue;
    }
    if (!existsSync(join(dist, ref.slice("/ui/".length)))) {
      problems.push(`${ref} is referenced but was not built`);
    }
  }

  const inlineScript = /<script(?![^>]*\bsrc=)[^>]*>(.*?)<\/script>/s.exec(html);
  if (inlineScript !== null && inlineScript[1].trim() !== "") {
    problems.push("inline <script> body would be refused by the CSP");
  }
  if (/<style\b/.test(html)) {
    problems.push("inline <style> would be refused by the CSP");
  }
}

if (problems.length > 0) {
  for (const problem of problems) {
    process.stderr.write(`web build: ${problem}\n`);
  }
  process.exitCode = 1;
} else {
  process.stdout.write("web build: index.html references only built assets\n");
}
