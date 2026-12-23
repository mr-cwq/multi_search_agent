import assert from "node:assert/strict";

import { describe, it } from "vitest";

import { createSystemResolver } from "../src/adapters/http/system-resolver.js";

/**
 * The system resolver, against the machine's own DNS.
 *
 * Two cases only, and both are about the shape of the answer rather than about a
 * particular record: a name that resolves has to come back as a list of addresses
 * (loopback resolves on every machine, and to one of exactly two things), and a
 * name that does not resolve has to be a skip with `unresolvable` — not a thrown
 * error, and not an empty list that the caller would later read as "no address
 * was allowed".
 */

describe("the system resolver", () => {
  it("answers with every address a name has", async () => {
    const resolved = await createSystemResolver().resolve("localhost");

    assert.equal(resolved.ok, true, resolved.ok ? "" : resolved.error.message);
    if (resolved.ok) {
      assert.equal(resolved.value.length >= 1, true);
      assert.equal(
        resolved.value.every((address) => address === "127.0.0.1" || address === "::1"),
        true,
        `unexpected addresses: ${resolved.value.join(", ")}`,
      );
    }
  });

  it(
    "reports a name that does not resolve as a skip, not as a crash",
    async () => {
      const resolved = await createSystemResolver().resolve("nothing-resolves-here.invalid");

      assert.equal(resolved.ok, false);
      if (!resolved.ok) {
        assert.equal(resolved.error.code, "E_FETCH_BLOCKED");
        assert.equal(resolved.error.details?.["reason"], "unresolvable");
        assert.equal(resolved.error.details?.["target"], "nothing-resolves-here.invalid");
        assert.match(resolved.error.message, /does not resolve/u);
      }
    },
    15_000,
  );
});
