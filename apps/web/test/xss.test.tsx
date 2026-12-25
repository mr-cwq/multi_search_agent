import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ReportView } from "../src/views/ReportView";
import { ATTACK_SAMPLES, reportWithAttacks } from "./report-fixture";
import { clientAnswering } from "./support/fake-client";

/**
 * The page renders untrusted text as text.
 *
 * Two halves, because either alone would be a promise without evidence:
 *
 * - **The source has no sink.** `dangerouslySetInnerHTML` is the one API in React that
 *   turns a string into markup, and this stage's count is zero — not "one, inside a
 *   sanitizer". A sanitizer is an allowlist that has to stay right forever; no sink is
 *   a property that cannot regress by editing an allowlist.
 * - **The fixtures do not become elements.** Six attack strings go in as a report's
 *   title, claim texts, quote and URL, and the page is asked for elements whose tag
 *   names only markup could have produced. `&lt;script&gt;` must arrive as the
 *   characters a reader sees, not as the tag they spell.
 */

afterEach(() => {
  cleanup();
});

/** Every `.ts`/`.tsx` under a directory, skipping the built output and the tests. */
function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);

    if (statSync(path).isDirectory()) {
      return name === "node_modules" || name === "dist" ? [] : sources(path);
    }

    return /\.tsx?$/u.test(name) ? [path] : [];
  });
}

/**
 * The page's own source, found from wherever the runner started.
 *
 * The suite's root is `apps/web`, so a run started there sees `src`; one started at
 * the repository root sees `apps/web/src`. The suite runs under happy-dom, where
 * `import.meta.url` is not a `file:` URL, so the path is resolved from `cwd` rather
 * than from the module's own address.
 */
const WEB_SRC = [join("apps", "web", "src"), "src"]
  .map((candidate) => resolve(process.cwd(), candidate))
  .find((candidate) => existsSync(candidate));

if (WEB_SRC === undefined) {
  throw new Error("the suite could not find apps/web/src from its working directory");
}

describe("the source", () => {
  it("has no `dangerouslySetInnerHTML`, so there is no sink for a claim to reach", () => {
    const files = sources(WEB_SRC);

    expect(files.length).toBeGreaterThan(10);

    const offenders = files.filter((file) => readFileSync(file, "utf8").includes("dangerouslySetInnerHTML"));

    expect(offenders).toEqual([]);
  });

  it("does not build markup from strings anywhere else either", () => {
    const files = sources(WEB_SRC);
    const offenders = files.filter((file) => {
      const source = readFileSync(file, "utf8");

      return /new DOMParser|document\.write|\.innerHTML\s*=|insertAdjacentHTML/u.test(source);
    });

    expect(offenders).toEqual([]);
  });
});

describe("a report full of attack strings", () => {
  it("draws every sample as characters, and creates no element from any of them", async () => {
    render(<ReportView id="run_01" client={clientAnswering(reportWithAttacks())} />);

    // The title, verbatim, including the `<script>` it contains.
    await screen.findByText(`攻击样本 ${ATTACK_SAMPLES[0]}`);

    for (const sample of ATTACK_SAMPLES.slice(0, 3)) {
      expect(screen.getByText(`断言 ${sample}`)).toBeTruthy();
    }

    // Nothing a tag name would have produced exists on the page.
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("svg")).toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("keeps an already-escaped sample escaped, rather than decoding it into markup", async () => {
    const escaped = ATTACK_SAMPLES[4];
    const report = reportWithAttacks();

    render(
      <ReportView
        id="run_01"
        client={clientAnswering({
          ...report,
          sections: [{ title: escaped, claims: [{ id: "c1", text: escaped, citations: [1] }] }],
        })}
      />,
    );

    // The characters a reader sees are the characters in the data: `&lt;` stays
    // `&lt;`, and no `<script>` was produced by decoding it. Two nodes carry it — the
    // section title and the claim — and both are text.
    expect(await screen.findAllByText(escaped)).toHaveLength(2);
    expect(document.querySelector("script")).toBeNull();
  });

  it("keeps an attack string in a quote a text node inside the panel", async () => {
    render(<ReportView id="run_01" client={clientAnswering(reportWithAttacks())} />);

    const badges = await screen.findAllByLabelText("引用 1");
    fireEvent.click(badges[0] as HTMLElement);

    const panel = screen.getByRole("complementary");

    expect(panel.textContent).toContain(`原文 ${ATTACK_SAMPLES[3]}`);
    expect(panel.querySelector("a")).toBeNull();
    expect(panel.querySelector("script, img, svg, iframe")).toBeNull();
  });
});
