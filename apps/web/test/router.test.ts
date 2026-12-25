import { describe, expect, it } from "vitest";

import viteConfigSource from "../vite.config.ts?raw";
import { BASE, parseRoute, routeHref } from "../src/router";

/**
 * The deep-link promise, as a pure function.
 *
 * `/ui/runs/<id>` has to answer without anyone having clicked through the list, so
 * "which page is this" cannot depend on navigation history. That is why this is a
 * function of a pathname and why it is tested without a browser.
 */
describe("which page an address asks for", () => {
  it("treats the root, with or without its slash, as the list", () => {
    expect(parseRoute("/ui/", "/ui/")).toEqual({ name: "runs" });
    expect(parseRoute("/ui", "/ui/")).toEqual({ name: "runs" });
    expect(parseRoute("/ui/runs", "/ui/")).toEqual({ name: "runs" });
    expect(parseRoute("/ui/runs/", "/ui/")).toEqual({ name: "runs" });
  });

  it("reads one run id out of a deep link", () => {
    expect(parseRoute("/ui/runs/run_01", "/ui/")).toEqual({ name: "run", id: "run_01" });
    expect(parseRoute("/ui/runs/run_01/", "/ui/")).toEqual({ name: "run", id: "run_01" });
  });

  it("does not turn two segments into one run called `a/b`", () => {
    expect(parseRoute("/ui/runs/a/b", "/ui/")).toEqual({ name: "unknown", path: "/ui/runs/a/b" });
  });

  it("refuses to answer for a path outside the mount", () => {
    // The app is mounted at `/ui/`; `/healthz` is the API's, and a page that claimed
    // it would be a router guessing at somebody else's route.
    expect(parseRoute("/healthz", "/ui/")).toEqual({ name: "unknown", path: "/healthz" });
    expect(parseRoute("/", "/ui/")).toEqual({ name: "unknown", path: "/" });
  });

  it("handles a base of `/`, which is what a test that does not care passes", () => {
    expect(parseRoute("/", "/")).toEqual({ name: "runs" });
    expect(parseRoute("/runs/run_01", "/")).toEqual({ name: "run", id: "run_01" });
  });

  it("decodes an id that arrived percent-encoded", () => {
    expect(parseRoute("/ui/runs/run%2F01", "/ui/")).toEqual({ name: "run", id: "run/01" });
  });

  it("reads the metrics page at `signals`, because `/ui/metrics` is the JSON face", () => {
    // One address cannot answer two content types (ADR-0028), so the page takes its own
    // name and tells the reader where the JSON is.
    expect(parseRoute("/ui/signals", "/ui/")).toEqual({ name: "signals" });
    expect(parseRoute("/ui/signals", "/ui/")).not.toEqual({ name: "unknown", path: "/ui/signals" });
  });

  it("reads a run's report one segment past the run, and nothing further", () => {
    expect(parseRoute("/ui/runs/run_01/report", "/ui/")).toEqual({ name: "report", id: "run_01" });
    // The report is a leaf: `/report/x` and `/reports` are neither a page nor a sub-page.
    expect(parseRoute("/ui/runs/run_01/report/x", "/ui/")).toEqual({
      name: "unknown",
      path: "/ui/runs/run_01/report/x",
    });
    expect(parseRoute("/ui/runs/run_01/reports", "/ui/")).toEqual({
      name: "unknown",
      path: "/ui/runs/run_01/reports",
    });
  });
});

describe("the mount the app is built for", () => {
  it("is the one `vite.config.ts` declares, so a link pasted from a browser resolves", () => {
    // Two files name the mount, and a page mounted somewhere its build is not is a
    // page whose every absolute link 404s. Reading the config's own text is the only
    // way a browser-side test can see it.
    expect(BASE).toBe("/ui/");
    expect(viteConfigSource).toContain('base: "/ui/"');
  });
});

describe("the address a link points at", () => {
  it("is absolute and under the mount", () => {
    expect(routeHref({ name: "runs" }, "/ui/")).toBe("/ui/");
    expect(routeHref({ name: "run", id: "run_01" }, "/ui/")).toBe("/ui/runs/run_01");
    expect(routeHref({ name: "signals" }, "/ui/")).toBe("/ui/signals");
  });

  it("round-trips through the router", () => {
    const href = routeHref({ name: "run", id: "run_01" }, "/ui/");

    expect(parseRoute(href, "/ui/")).toEqual({ name: "run", id: "run_01" });
  });

  it("round-trips a report too, under the run it belongs to", () => {
    const href = routeHref({ name: "report", id: "run_01" }, "/ui/");

    expect(href).toBe("/ui/runs/run_01/report");
    expect(parseRoute(href, "/ui/")).toEqual({ name: "report", id: "run_01" });
  });
});
