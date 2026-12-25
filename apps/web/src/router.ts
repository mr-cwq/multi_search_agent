/**
 * Which page the address bar is asking for.
 *
 * Hand-written rather than a router library: the read face has four addresses, and
 * a dependency that owns history for four addresses would be the largest thing in
 * the bundle (ADR-0025's ledger is closed on purpose). `parseRoute` is a pure
 * function of a pathname, so the deep-link claim is testable without a browser.
 *
 * The base is `/ui/` in development as well as in the build. One URL space is what
 * makes "paste this link to a colleague" a claim that holds locally rather than only
 * behind `@fastify/static`.
 */

export type Route =
  | { readonly name: "runs" }
  | { readonly name: "run"; readonly id: string }
  | { readonly name: "report"; readonly id: string }
  | { readonly name: "signals" }
  | { readonly name: "unknown"; readonly path: string };

/**
 * Where the app is mounted, as one literal.
 *
 * A literal rather than `import.meta.env.BASE_URL`: the same string then holds under
 * Vite, under `@fastify/static`, and under a test that renders the app with no dev
 * server involved — and `test/router.test.ts` reads `vite.config.ts` and fails if the
 * two ever name different mounts. An env lookup would have made the test's answer
 * depend on which config the runner happened to load.
 */
export const BASE = "/ui/";

/**
 * `null` when the pathname is outside the base — the app was mounted at `/ui/`, so
 * `/healthz` is not a page it may answer for.
 */
function stripBase(pathname: string, base: string): string | null {
  const root = base.endsWith("/") ? base.slice(0, -1) : base;

  if (root === "") {
    return pathname.replace(/^\/+/u, "");
  }
  if (pathname === root) {
    return "";
  }
  if (pathname.startsWith(`${root}/`)) {
    return pathname.slice(root.length + 1);
  }

  return null;
}

export function parseRoute(pathname: string, base: string = BASE): Route {
  const rest = stripBase(pathname, base);
  if (rest === null) {
    return { name: "unknown", path: pathname };
  }

  const segments = rest.split("/").filter((segment) => segment !== "");

  if (segments.length === 0) {
    return { name: "runs" };
  }

  const [first, second, ...more] = segments;

  if (first === "runs" && second === undefined) {
    return { name: "runs" };
  }
  // A run id is one segment. `/ui/runs/a/b` is not a run called `a/b`, and a route
  // that guessed would be a 404 dressed as a page.
  if (first === "runs" && second !== undefined && more.length === 0) {
    return { name: "run", id: decodeURIComponent(second) };
  }
  // `/ui/runs/:id/report` — the run's product, at the run's own address plus one
  // segment. Nothing else may follow `report`: a fourth segment is not a sub-page.
  if (first === "runs" && second !== undefined && more.length === 1 && more[0] === "report") {
    return { name: "report", id: decodeURIComponent(second) };
  }

  // `signals`, not `metrics`: `/ui/metrics` is the JSON face of the same fold
  // (ADR-0028), and a page that took that address would be the one URL answering two
  // content types. The page says where the JSON is; the address is the page's own.
  if (first === "signals" && second === undefined) {
    return { name: "signals" };
  }

  return { name: "unknown", path: pathname };
}

/** The address a link should point at. Always absolute, always under the base. */
export function routeHref(route: Route, base: string = BASE): string {
  const root = base.endsWith("/") ? base.slice(0, -1) : base;

  switch (route.name) {
    case "runs":
      return `${root}/`;
    case "run":
      return `${root}/runs/${encodeURIComponent(route.id)}`;
    case "report":
      return `${root}/runs/${encodeURIComponent(route.id)}/report`;
    case "signals":
      return `${root}/signals`;
    case "unknown":
      return `${root}/`;
  }
}
