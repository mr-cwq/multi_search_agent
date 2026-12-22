import { describe, expect, it } from "vitest";

import { resolveTarget } from "../src/application/resolve-target.js";
import { ok } from "../src/domain/result.js";
import type { Result } from "../src/domain/result.js";
import type { AppError } from "../src/domain/errors.js";
import type { Resolver } from "../src/ports/resolver.js";

function recordingResolver(answers: readonly (readonly string[])[]): {
  readonly calls: string[];
  readonly resolver: Resolver;
} {
  const calls: string[] = [];

  const resolver: Resolver = {
    resolve: (host): Promise<Result<readonly string[], AppError>> => {
      calls.push(host);
      const next = answers[calls.length - 1] ?? [];

      return Promise.resolve(ok(next));
    },
  };

  return { calls, resolver };
}

describe("resolveTarget", () => {
  it("asks about the host once and returns the addresses it validated", async () => {
    const { calls, resolver } = recordingResolver([
      ["93.184.216.34", "2606:4700::1111"],
      ["10.0.0.1"],
    ]);

    const target = await resolveTarget(resolver, "https://example.com/a");

    expect(target.ok && target.value).toEqual({
      url: "https://example.com/a",
      scheme: "https",
      host: "example.com",
      port: 443,
      addresses: ["93.184.216.34", "2606:4700::1111"],
    });
    expect(calls).toEqual(["example.com"]);
  });

  it("does not ask twice, so a second answer cannot swap the address under it", async () => {
    const { calls, resolver } = recordingResolver([["93.184.216.34"], ["127.0.0.1"]]);

    const target = await resolveTarget(resolver, "https://example.com/a");

    expect(target.ok && target.value.addresses).toEqual(["93.184.216.34"]);
    expect(calls).toHaveLength(1);
  });

  it("refuses without dialling when the answer contains a private address", async () => {
    const { resolver } = recordingResolver([["93.184.216.34", "10.0.0.1"]]);

    const target = await resolveTarget(resolver, "https://example.com/a");

    expect(target.ok).toBe(false);
    if (!target.ok) {
      expect(target.error.code).toBe("E_FETCH_BLOCKED");
      expect(target.error.details?.["reason"]).toBe("private_address");
    }
  });

  it("resolves nothing for an address literal and judges it directly", async () => {
    const { calls, resolver } = recordingResolver([]);

    const loopback = await resolveTarget(resolver, "http://127.0.0.1/admin");
    expect(loopback.ok).toBe(false);
    if (!loopback.ok) {
      expect(loopback.error.details?.["reason"]).toBe("private_address");
    }

    const metadata = await resolveTarget(resolver, "http://169.254.169.254/latest/meta-data/");
    expect(metadata.ok).toBe(false);
    if (!metadata.ok) {
      expect(metadata.error.details?.["reason"]).toBe("metadata_address");
    }

    expect(calls).toEqual([]);
  });

  it("judges an IPv6 literal without asking a resolver either", async () => {
    const { calls, resolver } = recordingResolver([]);

    const target = await resolveTarget(resolver, "http://[2606:4700::1111]/a");

    expect(target.ok && target.value.addresses).toEqual(["2606:4700::1111"]);
    expect(calls).toEqual([]);
  });

  it("stops before resolving when the URL itself is not dialable", async () => {
    const { calls, resolver } = recordingResolver([["93.184.216.34"]]);

    const target = await resolveTarget(resolver, "http://example.com:8080/a");

    expect(target.ok).toBe(false);
    expect(calls).toEqual([]);
  });
});
