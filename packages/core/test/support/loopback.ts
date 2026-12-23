import { resolveTarget } from "../../src/application/resolve-target.js";
import { ok } from "../../src/domain/result.js";
import type { AppError } from "../../src/domain/errors.js";
import type { Result } from "../../src/domain/result.js";
import type { FetchTarget } from "../../src/ports/fetch.js";
import type { Resolver } from "../../src/ports/resolver.js";
import type { FixtureSite } from "./fixture-site.js";

/**
 * The two things every suite that fetches from the fixture site needs: a target
 * for one of its routes, and the real hop guard with the fixture's own port
 * trusted.
 *
 * The concession is narrow on purpose. `checkTargetUrl` only allows 80 and 443,
 * and a test machine cannot hold either, so the site's own port is handed a
 * target directly; every redirect the fixtures send anywhere else goes through
 * `resolveTarget` and is refused by the code under test.
 */

/** The fixture hosts are literals; a real DNS query here is a bug. */
export const NO_DNS: Resolver = {
  resolve: () => {
    throw new Error("the hop guard asked DNS about a host it should not have resolved");
  },
};

export function targetFor(site: FixtureSite, path: string, host = "127.0.0.1"): FetchTarget {
  return {
    url: `http://${host}:${String(site.port)}${path}`,
    scheme: "http",
    host,
    port: site.port,
    addresses: ["127.0.0.1"],
  };
}

export function hopResolver(
  site: FixtureSite,
): (url: string) => Promise<Result<FetchTarget, AppError>> {
  return async (url) => {
    const parsed = new URL(url);

    if (parsed.protocol === "http:" && parsed.port === String(site.port)) {
      return ok({
        url,
        scheme: "http",
        host: parsed.hostname,
        port: site.port,
        addresses: ["127.0.0.1"],
      });
    }

    return resolveTarget(NO_DNS, url);
  };
}
