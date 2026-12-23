import { lookup } from "node:dns/promises";

import { appError } from "../../domain/errors.js";
import type { AppError } from "../../domain/errors.js";
import { err, ok } from "../../domain/result.js";
import type { Result } from "../../domain/result.js";

import type { Resolver } from "../../ports/resolver.js";

/**
 * The system's own DNS, asked once per name.
 *
 * `all: true` because the address list is what the SSRF gate judges and what the
 * socket has to land on: a name with one public and one private answer must be
 * refused, and asking for a single address would hide half the answer. `verbatim`
 * keeps the resolver's order, so the address the system prefers is the one tried
 * first.
 *
 * A name that does not resolve is not a missing page: it is a skip, with the
 * reason `unresolvable`, which is why the failure keeps its own code rather than
 * being flattened into a fetch error.
 */
export function createSystemResolver(): Resolver {
  return {
    async resolve(host: string): Promise<Result<readonly string[], AppError>> {
      try {
        const records = await lookup(host, { all: true, verbatim: true });

        if (records.length === 0) {
          return err(unresolvable(host, "the name has no addresses"));
        }

        return ok(records.map((record) => record.address));
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);

        return err(unresolvable(host, detail));
      }
    },
  };
}

function unresolvable(host: string, detail: string): AppError {
  return appError("E_FETCH_BLOCKED", `${host} does not resolve: ${detail}`, {
    reason: "unresolvable",
    target: host,
  });
}
